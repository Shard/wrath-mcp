#!/usr/bin/env bun
/**
 * Emit `sdk/API.md` from the public `WrathClient` + `StateCache` surface.
 *
 * The doc is the model's reference for exact signatures, so it must never drift
 * from the code and must never advertise a method that does not exist (runs
 * have recorded models burning turns inventing `mineRock`-shaped helpers). This
 * generator is therefore self-checking against the *live* prototypes:
 *
 *   - every documented member must exist on the prototype (no invented rows),
 *   - every public prototype member must be documented or explicitly listed as
 *     internal plumbing (no silent undocumented surface),
 *
 * so adding a public method without a row here fails the build, and renaming or
 * removing one fails it too. The signature/purpose text is curated (runtime
 * introspection cannot recover TypeScript types); the *names* are verified.
 *
 * Output is deterministic — no date, no version, stable ordering — so
 * `docs:api:check` (regenerate + `git diff --exit-code`) only ever fires on a
 * real surface change or a hand-edit.
 *
 * Run: `bun run docs:api` (writes the file) — from anywhere; the path is
 * resolved from this file, not the cwd.
 */

import { join } from "node:path";
import {
  WrathClient,
  StateCache,
  EventStream,
  KNOWN_ERROR_CODES,
  TRAINER_SPELL_STATE,
  WrathRequestError,
  WrathTransportError,
} from "./src/index";
import { CLIENT_PLUMBING } from "./src/client";
import { EventAbortedError, EventTimeoutError } from "./src/events";

/** One documented member: its name (verified against the prototype), signature, and one-line purpose. */
interface Row {
  /** The exact prototype member name — cross-checked at generate time. */
  readonly name: string;
  /** Full call signature as it appears in the source. */
  readonly sig: string;
  /** One line: what it does. No strategy. */
  readonly purpose: string;
}

// --------------------------------------------------------------- client rows

/**
 * Session, connection and query endpoints: they return their HTTP answer
 * directly (createSession blocks server-side up to 20s for the login verdict),
 * so they are neither "ack-only" raw actions nor event-waiting helpers.
 */
const CLIENT_ENDPOINTS: readonly Row[] = [
  { name: "createSession", sig: "createSession({ character, race?, class? }): Promise<SessionResponse>", purpose: "Create or reuse the character and enter the world; blocks until in-world or failed." },
  { name: "deleteSession", sig: "deleteSession(): Promise<DeleteSessionResponse>", purpose: "Log the character out (a client-style disconnect)." },
  { name: "logout", sig: "logout(): Promise<DeleteSessionResponse>", purpose: "Alias for deleteSession()." },
  { name: "deleteCharacter", sig: "deleteCharacter(character, options?): Promise<CharacterDeleteResponse>", purpose: "Delete a character by name through the real delete path, with the module's required retries." },
  { name: "health", sig: "health(): Promise<HealthResponse>", purpose: "Module and world status; no auth, not session-scoped." },
  { name: "close", sig: "close(): void", purpose: "Stop observing: closes the event stream and settles the waits it was serving; does not log the character out. connect() reopens it." },
  { name: "selfKey", sig: "get selfKey: string | undefined", purpose: "Our own guid once the session response has seeded it." },
];

/** Helpers: they wait for the game's verdict and return it as a value. */
const CLIENT_HELPERS: readonly Row[] = [
  { name: "moveTo", sig: "moveTo(target, options?): Promise<MoveResult>", purpose: "Walk to a point { x, y, z }, a unit, a guid, or the name of something in view (its cached position; the guid rides along so the module resolves z to the ground under the unit) and wait for the server's arrive/target_off_mesh/transferred/teleported/… verdict; a target nothing in view answers to comes back as status \"unknown_target\", and a dead body that is not released is refused as status \"dead\" with nothing sent (a ghost walks); while a root holds the character the module refuses the move as status \"rooted\" with nothing sent, and a walk one stops ends \"rooted\" where it stood (a stun: \"stunned\", likewise); a target that is not walkable ground comes back as status \"target_off_mesh\" with nearest — the walkable point closest to it within 20y that you can walk to from where you stand, or null; status \"path_incomplete\" (no continuous route) carries reachedPos — { x, y, z }, how far the route got, or on a flown leg how far the straight line is clear — and status \"drop\" carries it as the edge: read the field, the hint only repeats it. One move reaches at most 250y in a straight line (x/y) from where you stand, and a flown one 250y up or down as well: a farther target is refused as status \"too_far\" with nothing moved, so a longer trip is several moves. A snippet is ended at 30 seconds, so a moveTo awaited in one covers only about 200y at run speed: a longer walk belongs in a routine, or a moveToAsync you check on. An arrival aboard a tram car or boat carries onTransport { guid, entry }, and state.self.position then follows the ride (WB_RIDE_PROGRESS). A route that steps off a ledge — including off the edge where walkable ground ends short of a target below it — is taken when the estimated fall damage (the server's rule: nothing under 13.48y, then rising with height) is under 80% of current health — a ghost always — and the arrival's hint says what it cost; otherwise status \"drop\" with the estimate, and { force: true } takes it anyway. A step that would land underground is refused even with force (status \"drop\", with surfaceZ). A character the server has told it can fly (a flying mount where flying is allowed, a flight form) flies the leg in a straight line at the z given — flight: true on the result, path_incomplete with where the line was clear when it runs into terrain or a building — with { fly: true } (state.self.canFly says whether it can), or when it is already in the air after a flight that ended there (state.self.airborne); never on its own: a ground refusal stays a refusal, its hint naming { fly: true }. A flight ends on the ground when the point is on it, in the water swimming when it is in water, else in the air, hovering, where later moves fly too. A move swims where it meets deep water, as a client does, at swim speed: along the surface where the route crosses water, and under it to a point below the surface, in a straight line from water you are in or a dive from the surface over the point (a swim up from under the surface the same way) — status \"path_incomplete\" with swim: true and where the line is clear when it runs into rock or the bed. Ground across water from where you stand (a pool's far side, a portal past it) is reached the same way: the move walks into the water, swims across and climbs out. A verdict on your own move carries swimming: true while you swim. A flight into water swims on from where it enters, and the server treats the mount as it treats a client's (a flying mount comes off). Under the surface the breath bar runs (state.self.mirrorTimers) and drowning follows when it empties. { fly: true } without the ability to fly is refused as status \"cannot_fly\", and a move while in the air (a jump, a knockback, a fall after the ability to fly is lost) as status \"falling\", both with nothing sent. A knockback ends a walk as status \"knocked_back\"; the body comes down where it was thrown. Areatriggers fire by themselves wherever a move takes the character, walked or flown, as a client's do: an exploration objective's credit, a dungeon portal's transfer, an inn's rest (no call sends one, and none is needed)." },
  { name: "jump", sig: "jump({ forward?, timeout? }?): Promise<JumpResult>", purpose: "Jump as the client's jump key does — in place, or forward at the run speed along your facing (face first) — and wait for the landing: { ok: true, status: \"landed\", position, fromZ, swimming? }. A jump rises about 1.6 yards, so it does not clear a step moveTo refuses as a climb (path_incomplete with a positive dz). Refused with nothing sent, as a value with a hint: moving (stop first), falling (already in the air), flying, in_flight (a flight path or a charge), stunned, rooted, swimming (a swimmer rises with moveTo to a point above it), on_transport, controlling. Ended before a landing by what the client sees: interrupted when the character died (a fall into the void under the map kills, or the fall it landed from did), teleported with position when the server put it elsewhere (a ghost there is sent to its graveyard); unconfirmed when none of these is reported in time (by default the arc's own time to land, or 30s when no ground lies under it)." },
  { name: "killTarget", sig: "killTarget(target: GuidOrUnit, options?): Promise<KillResult>", purpose: "Approach and auto-attack until the target or we drop; returns how the fight ended. It only auto-attacks (melee, or with range the ranged auto-attack) and casts nothing else: castSpell from your own code runs alongside it while it fights. { range: N } fights from up to N yards with the ranged auto-attack your ranged slot fires — Auto Shot (75) for a bow, gun or crossbow (Shoot, 3018, without Auto Shot), Shoot (5019) for a wand, Throw (2764) for a thrown weapon — walking closer when the target moves out of range or no shot goes off. Inside melee reach the server holds Auto Shot and stops Shoot and Throw, so while the target is there it swings in melee instead, as a client's auto-attack does, and shoots again once the target is beyond melee reach; a wand keeps shooting in melee and never swings. The result's attack names the ranged attack, shots counts its shots and swings the melee swings. A spell of your own also stops Shoot and Throw, which start again once it is done. An empty ranged slot, an attack not in your spellbook, or a bow, gun or crossbow with no ammunition set is answered status \"no_ranged_attack\" with nothing sent. Called while dead (a body or a ghost) it answers status \"dead\" with nothing sent. A timeout's detail names the creatures in view targeting you (name ×count) and your health %." },
  { name: "lootCorpse", sig: "lootCorpse(target: GuidOrUnit, options?): Promise<LootResult>", purpose: "Empty a corpse and report what actually entered the bags (confirmed pushes, not the window). { status: \"refused\", reason, error, hint } is the server refusing to open the loot — error names why (too_far, didnt_kill, locked, …) — and there is no window to close. { status: \"none_stored\", window, hint } is a window whose items did not enter the bags: hint carries the server's inventory refusal (your bags are full, …) when it sent one. A window slot up for a group roll (slotType 1) is never stored: the result's hint names the open roll and the sdk.lootRoll(...) call that votes on it. A chest flagged locked is opened with its key when you carry one; without one, { status: \"locked\", keys, lockpick, hint } with nothing sent. A herb or a vein is gathered the same way: it casts your gathering spell at the node, waits and empties it; { status: \"not_opened\", hint } says what it wanted (the tool, the skill, another try). It also empties a window something else opened on the target: a corpse you cast Skinning at, a fishing bobber you used, an item you disenchanted (its guid)." },
  { name: "acceptQuestFrom", sig: "acceptQuestFrom(npcGuid: GuidOrUnit, questId, options?): Promise<QuestAcceptResult>", purpose: "Take a quest from an NPC and confirm it landed in the quest log. Statuses: accepted / already_in_log / not_offered / nothing_on_offer / inventory_full / quest_log_full / too_far / refused. A success carries areas, where the quest then wants you: the pois questAreas(questId) answers (absent, with a hint, when the answer did not come in time)." },
  { name: "turnInQuest", sig: "turnInQuest(npcGuid: GuidOrUnit, questId, rewardIndex?, options?): Promise<QuestTurnInResult>", purpose: "Hand a finished quest back and take a reward. With no rewardIndex, a reward window offering a choice of items returns choose_reward with the choices (index, item) and takes nothing; call again with the index." },
  { name: "questsAvailableFrom", sig: "questsAvailableFrom(npcGuid: GuidOrUnit, options?): Promise<{ ok, quests }>", purpose: "What an NPC is offering right now; an empty list is an answer, not an error." },
  { name: "questAreas", sig: "questAreas(questIds?: number | number[], options?): Promise<QuestAreasResult>", purpose: "Where a quest's objectives and its turn-in are: the objective areas (quest POIs) a client's world map draws for quests in the log (every quest in it when none is named): answered lists { questId, title, pois: [{ objectiveIndex, map, points: [{ x, y }], … }] }, each area a polygon in world x/y with no z, objectiveIndex -1 the turn-in; pois is empty when the server has none. no_quests / not_in_log mean nothing was sent. Kept in state.questPois." },
  { name: "trainerList", sig: "trainerList(npcGuid: GuidOrUnit, options?): Promise<TrainerListResult>", purpose: "What a trainer teaches, each row with derived learnable/affordable; too_far with the distance, nothing sent, when the trainer is out of reach." },
  { name: "buySpell", sig: "buySpell(npcGuid: GuidOrUnit, spellId, options?): Promise<BuySpellResult>", purpose: "Learn one spell from a trainer for money; returns learned, buy_failed, or too_far (nothing sent). When the row taught other spells (a profession's rank does), learned: [{ spellId, name }] lists what your spellbook now holds; those are the ids to cast." },
  { name: "equipItem", sig: "equipItem(bagOrName: number | string, slot?, options?): Promise<EquipItemResult>", purpose: "Equip a carried item — its bag/slot as `state.bag()` lists them (255/23-38 for the backpack, a worn bag's equip slot 19-22 with slots 0..numSlots-1), or its name in place of the bag — and wait for the server's verdict; returns equipped (with replaced: the item it displaced into the bags, when that slot was worn), not_equipped with the InventoryResult reason (proficiency, level, a two-hander blocking a shield, …), or no_item when the name matches nothing carried or two different items." },
  { name: "sellItem", sig: "sellItem(vendor: GuidOrUnit, itemGuid: GuidArg, count?, options?): Promise<SellItemResult>", purpose: "Sell a carried item to a vendor and wait for the server's verdict; omit count to sell the whole stack. The vendor takes a name in view, itemGuid stays the item's own guid string from state.bag(). Returns sold (with the copper earned), refused with the server's SELL_ERR code, its name and a hint, or timeout when neither the sale nor a refusal arrived." },
  { name: "showTaxiNodes", sig: "showTaxiNodes(npcGuid: GuidOrUnit, options?): Promise<TaxiWindow>", purpose: "Open a flight master's window (gossipHello, then its taxi option) and return it: the node the master stands at and the nodes this character has visited, each { nodeId, name, map, x, y, z } as the client's flight map draws it — the only destinations the server accepts, and only those one flight path away (a farther one gets no reply: fly a hop at a time, or give the hops). At a master not yet visited the first hello only discovers its node, so the call greets it again, as a player clicks twice." },
  { name: "activateTaxi", sig: "activateTaxi(npcGuid: GuidOrUnit, dest: TaxiDest | TaxiDest[], options?): Promise<ActivateTaxiResult>", purpose: "Fly from the master's node to a known node by name or id (resolved against state.lastTaxiNodes(guid)), or along a list of known hops in order (the server flies the chain, charging each leg as it starts; the SDK computes no route); returns accepted, refused with the server's reply code and a hint, or unanswered when the server's silence says no single flight path joins two consecutive nodes. The ride is state.self.taxiFlight; once it is true, state.self.taxiEta?.value.landsAt is when it lands (wall-clock ms; undefined until the flight's spline has arrived), state.self.position stays the take-off point until then, marked inFlight: true, and the landing puts it on the ground under the flight's last point." },
  { name: "dismount", sig: "dismount(options?): Promise<DismountResult>", purpose: "Get off the mount (the client's Dismount, CMSG_CANCEL_MOUNT_AURA) and wait for state.self.mounted to read false: dismounted, or unconfirmed with a hint; not_mounted, in_flight (a flight path keeps you mounted until it lands) and airborne (hovering on a flying mount: land first with moveTo to a ground point) are answered with nothing sent." },
  { name: "spellClick", sig: "spellClick(target: GuidOrUnit): Promise<SpellClickResult>", purpose: "Click a unit's spellclick (the vehicle cursor: a steed, a cannon, a cart; CMSG_SPELLCLICK) and let the server seat you or possess for you: a seat shows as state.self.vehicle, a driving seat or a possession as state.self.control naming the unit, whose spells are then on state.pet() for petCast. Ack-only; no_spellclick (the unit in view has no spellclick flag: nothing to click, or its seats are full) is answered with nothing sent." },
  { name: "leaveVehicle", sig: "leaveVehicle(options?): Promise<LeaveVehicleResult>", purpose: "Leave the vehicle you sit in (the Leave Vehicle button: CMSG_DISMISS_CONTROLLED_VEHICLE from the driving seat, else CMSG_REQUEST_VEHICLE_EXIT) and wait for the exit spline that clears state.self.vehicle: left, or unconfirmed with a hint (a seat that forbids leaving is refused silently); not_in_vehicle is answered with nothing sent. A possessed unit is not a vehicle: its own recall spell on state.pet() ends it." },
  { name: "changeSeat", sig: "changeSeat(seat: number, options?): Promise<ChangeSeatResult>", purpose: "Move to another seat of your vehicle (the vehicle frame's seat click; 0-based seat) and wait for its boarding spline on state.self.vehicle: seated, or unconfirmed with a hint (a taken seat, a seat that forbids switching and a seat that does not exist are all refused silently); not_in_vehicle is answered with nothing sent." },
  { name: "bindAtInnkeeper", sig: "bindAtInnkeeper(npcGuid: GuidOrUnit, options?): Promise<BindResult>", purpose: "Make an inn the Hearthstone's home the way a client does (gossip, the home option, confirm) and return the new bind point (also state.self.bindPoint)." },
  { name: "learnTalent", sig: "learnTalent(talentIdOrName: number | string, rank?, options?): Promise<LearnTalentResult>", purpose: "Spend a talent point — a talent id, or a name from the tree once queryTalentTree() has been called; rank is 0-based on the wire and defaults to the next point in that talent — and read the verdict off the SMSG_TALENTS_INFO answer; returns learned, not_learned, or unknown_talent / ambiguous_talent / no_tree." },
  { name: "queryTalentTree", sig: "queryTalentTree(options?): Promise<TalentTree>", purpose: "The class talent frame: tabs [{ tabId, name, page, pointsSpent, talents: [{ talentId, name, row, col, maxRank, ranks, pointsSpent, dependsOn, dependsOnRank }] }] plus unspentPoints; static per class, also state.talentTree()." },
  { name: "resetTalents", sig: "resetTalents(npcGuid: GuidOrUnit, options?): Promise<ResetTalentsResult>", purpose: "Unlearn all talents at a class trainer the way a client does (gossip, the unlearn option, confirm at the quoted cost); returns reset with the new state.talents(), refused (nothing to unlearn / not enough money), no_option when the menu has no unlearn entry, or too_far (nothing sent)." },
  { name: "inviteToGroup", sig: "inviteToGroup(name, options?): Promise<InviteResult>", purpose: "Invite a player by name and return the server's verdict on the invite (invited = delivered, not yet accepted; refused carries the reason). Their answer lands in state.group(): inGroup, or lastDecline." },
  { name: "acceptGroupInvite", sig: "acceptGroupInvite(options?): Promise<GroupState | { ok: false, status: \"no_offer\", inGroup, hint }>", purpose: "Accept the pending invitation (state.group().pendingInvite) and return the party once the server lists it. With no invitation pending nothing is sent and the answer is no_offer, inGroup saying whether you are in a group already." },
  { name: "leaveGroup", sig: "leaveGroup(options?): Promise<GroupState>", purpose: "Leave the party and return the state once the server confirms." },
  { name: "acceptResurrection", sig: "acceptResurrection(options?): Promise<AcceptResurrectionResult>", purpose: "Accept the resurrection someone is offering you while dead (state.pendingResurrect) and wait for it: resurrected, unconfirmed (the accept went out and no resurrect was seen), or no_offer with nothing sent. You come back where the caster stands." },
  { name: "unstuck", sig: "unstuck(options?): Promise<UnstuckResult>", purpose: "The game's Help → \"I'm stuck\" (spell 7355; a 10s cast, 5-minute cooldown, usable while dead), confirmed by calling it twice: the first call sends nothing and answers confirm with what the server will do for you now; a second call within 60s casts it and waits: moved (with your position, zone and area), cast_failed with the reason, or unconfirmed." },
  { name: "openMailbox", sig: "openMailbox(mailbox: GuidOrUnit, options?): Promise<MailboxState>", purpose: "Use a mailbox game object (goType \"mailbox\", within reach) and wait for its frame; every other mail helper needs this open." },
  { name: "sendMail", sig: "sendMail(to, subject, body, { money?, cod?, items?: ({ bag, slot } | name)[] }?): Promise<MailResult>", purpose: "Send a mail from the open mailbox with optional money, COD and up to 12 carried items (each a bag/slot pair or an item name); returns sent, refused with the server's reason (postage 30c comes out of state.money), or no_mailbox / no_item." },
  { name: "mailList", sig: "mailList(options?): Promise<MailboxState>", purpose: "List the inbox at the open mailbox: mails [{ mailId, senderName, subject, body, money, cod, read, items: [{ itemGuidLow, itemId, name, count }] }]." },
  { name: "takeMailMoney", sig: "takeMailMoney(mailId, options?): Promise<MailResult>", purpose: "Take the money out of one mail (money_taken, or refused)." },
  { name: "takeMailItem", sig: "takeMailItem(mailId, itemGuidLow, options?): Promise<MailResult>", purpose: "Take one attached item out of a mail into the bags (item_taken, or refused with the inventory reason)." },
  { name: "deleteMail", sig: "deleteMail(mailId, options?): Promise<MailResult>", purpose: "Delete one mail (deleted, or refused)." },
  { name: "openAuctionHouse", sig: "openAuctionHouse(npcGuid: GuidOrUnit, options?): Promise<AuctionHouseState>", purpose: "Open the auction house at an auctioneer (state.units({ role: \"auctioneer\" }), within reach); every other auction call needs this open and you still there. house is \"alliance\", \"horde\" or \"neutral\": auctioneers of one house share the same auctions." },
  { name: "searchAuctions", sig: "searchAuctions({ name?, minLevel?, maxLevel?, class?, subClass?, inventoryType?, quality?, usable?, sort?, descending?, offset? }?): Promise<AuctionListResult>", purpose: "Search the auctions: name is part of the item's name, quality the lowest wanted, class/subClass/inventoryType the numbers an item's info carries, sort \"buyout\" (the default, cheapest first; no buyout sorts as 0), \"bid\", \"name\", \"level\", \"quality\", \"timeLeft\", \"count\" or \"seller\". Returns { auctions: [{ auctionId, itemId, name, count, quality, requiredLevel, bid, minBid, buyout, minutesLeft, sellerName, mine, winning }], total, nextOffset }: at most 50 rows a page, prices in copper for the whole stack, nextOffset the offset of the next page. Refused as too_far or no_answer when the auctioneer is out of reach. Printing a full page is long; print what you compare." },
  { name: "myAuctions", sig: "myAuctions(options?): Promise<AuctionListResult>", purpose: "Your own auctions in this house, in searchAuctions' rows; bid is set once someone has bid (the seller is told of a sale, not of a bid)." },
  { name: "myBids", sig: "myBids(options?): Promise<AuctionListResult>", purpose: "The auctions you are winning (winning true) and those you were outbid on this session that still run (winning false)." },
  { name: "postAuction", sig: "postAuction(item: { bag, slot } | name, { bid, buyout?, hours?: 12 | 24 | 48, count? }): Promise<PostAuctionResult>", purpose: "Put a carried item or stack up for auction: bid (the starting bid) and buyout are copper for the whole stack, hours defaults to 24, count to the whole stack. Returns posted with the auctionId and the deposit it costs, or refused with the reason (soulbound, no money for the deposit). A sale pays by mail an hour later, less the house's cut; an unsold item comes back by mail." },
  { name: "bidAuction", sig: "bidAuction(auctionId, copper, options?): Promise<BidAuctionResult>", purpose: "Bid on an auction, at least its minBid; the copper is taken now and mailed back if you are outbid. Returns bid (bought at or above the buyout), refused, no_answer when the server dropped it (outbid since you listed it), or bid_too_low / not_enough_money with nothing sent." },
  { name: "buyoutAuction", sig: "buyoutAuction(auctionId, options?): Promise<BidAuctionResult>", purpose: "Buy an auction you have listed at its buyout price; the item arrives by mail at once." },
  { name: "cancelAuction", sig: "cancelAuction(auctionId, options?): Promise<CancelAuctionResult>", purpose: "Cancel one of your auctions: the item comes back by mail, the deposit does not, and one with a bid on it costs you the house's cut of that bid." },
  { name: "joinArena", sig: "joinArena(battlemasterGuid: GuidOrUnit, { size: 2 | 3 | 5, group?: boolean }): Promise<JoinArenaResult>", purpose: "Queue for an unrated arena match at a battlemaster (state.units({ role: \"battlemaster\" }), within reach): alone, sided with whoever the queue finds, or with group: true as the party you lead, exactly size strong. Returns queued, or refused, not_leader, in_match, too_far or no_answer with a hint. The invitation comes later: watch for state.arena().phase === \"invited\"." },
  { name: "acceptArena", sig: "acceptArena(options?): Promise<AcceptArenaResult>", purpose: "Enter the match you were invited to, before state.arena().inviteSecondsLeft runs out; resolves entered once you are inside. The gates open a minute after the match is made. Each of a party accepts for itself." },
  { name: "leaveArena", sig: "leaveArena(options?): Promise<LeaveArenaResult>", purpose: "Leave the arena queue, decline an invitation (either takes the whole party that queued together out), or leave the match, back to where you accepted it. A match you leave while it runs goes on without you. Returns left_queue or left_match; in_combat means nothing was sent." },
  { name: "openBank", sig: "openBank(npcGuid: GuidOrUnit, options?): Promise<BankContents>", purpose: "Open the bank at a banker (state.units({ role: \"banker\" }), within reach) and return it; deposits and withdrawals need this open." },
  { name: "bankDeposit", sig: "bankDeposit(bagOrName: number | string, slot?, options?): Promise<BankMoveResult>", purpose: "Put a carried item (bag/slot as state.bag() lists it, or its name) in the bank; returns where it landed in state.bank(), refused with the inventory reason, or no_bank / no_item / too_far when nothing was sent." },
  { name: "lootRoll", sig: "lootRoll(itemNameOrIdOrRollGuid, choice: \"need\" | \"greed\" | \"pass\" | \"disenchant\", options?): Promise<LootRollResult>", purpose: "Vote on an open roll frame from state.pendingRolls() (by the item's name — exact, else a unique substring — its id, or the roll guid); rolled carries the number rolled, while no_pending_roll / ambiguous_roll / roll_not_allowed mean nothing was sent. The winner arrives as SMSG_LOOT_ROLL_WON." },
  { name: "readItem", sig: "readItem(bagOrName: number | string, slot?, options?): Promise<ReadItemResult>", purpose: "Read a carried book or letter (bag/slot as state.bag() lists it, or its name) and return its pages and text; no_item / not_readable mean nothing to read. The pages stay in state.itemTexts()." },
  { name: "bankWithdraw", sig: "bankWithdraw(bagOrName: number | string, slot?, options?): Promise<BankMoveResult>", purpose: "Take an item out of the bank (bag/slot as state.bank() lists it, or its name) into the bags; returns where it landed in state.bag(), refused, or no_bank / no_item / too_far." },
  { name: "waitForChat", sig: "waitForChat(match: string | (entry) => boolean, options?): Promise<ChatEntry>", purpose: "Wait for a chat line matching a string or predicate. A matching line already received answers at once; pass { includeBuffered: false } to wait for a new one. The predicate sees, and the call returns, the line as state.chat shows it: senderName is the player's name once a name query has answered, or a party member's name from the group roster before it has." },
  { name: "waitForNearby", sig: "waitForNearby(predicate: (obj) => boolean, options?): Promise<NearbyObject>", purpose: "Wait until an object in view satisfies the predicate." },
  { name: "waitForTransfer", sig: "waitForTransfer({ timeout?: ms, sinceSeq?, expectMap? }): Promise<TransferResult>", purpose: "Wait for a map transfer's server verdict: transferred (SMSG_NEW_WORLD) / aborted / refused (the portal refused in words: a level gate, a closed instance) / waiting / no_transfer / wrong_map. moveTo already does this when a portal takes the character." },
  { name: "waitForQuestObjective", sig: "waitForQuestObjective(questId, options?): Promise<QuestLogEntry>", purpose: "Wait until the quest log marks a quest's objectives complete." },
];

/**
 * Raw actions: one opcode each, acknowledged by HTTP; the game's outcome (a
 * cast failure, a gossip menu, a loot window) arrives on the event stream.
 * Taking a `GuidOrUnit` or resolving a gossip option by text is argument
 * convenience, not verdict-waiting; the RAW label is only about where the
 * outcome lands.
 */
const CLIENT_RAW: readonly Row[] = [
  { name: "say", sig: "say(text, { type?: \"say\" | \"party\" | \"yell\" | \"whisper\", to? }?): Promise<ActionResponse>", purpose: "Say something in local chat; type \"party\", \"yell\" or \"whisper\" (with to, the player's name) sends it to your party, as a yell, or to that one player. The line comes back as SMSG_MESSAGECHAT (state.chat); a whisper to nobody online by that name comes back as SMSG_CHAT_PLAYER_NOT_FOUND." },
  { name: "moveToAsync", sig: "moveToAsync(target, { force?, fly? }?): Promise<{ ok: true, action, moveId, pathLength?, hint? } | { ok: false, action, moveId, status, reachedPos?, hint? } | { ok: false, status: \"dead\" | \"unknown_target\", hint }>", purpose: "Queue a move without waiting — the call for a walk longer than your own time budget; same targets and the same 250y single-move cap as moveTo. A dispatched walk acks with its route length, pathLength (yards), and a hint when the route is far longer than the straight line (also in the harness block as moveToAsync long_route). No fall estimate here: a ledge answers drop on the WB_MOVE_RESULT event, and { force: true } walks it. A refusal already in when the ack returns (too_far, drop, target_off_mesh, rooted, …) is the answer: ok false with its status and hint (and, for path_incomplete and drop, reachedPos as moveTo gives it), nothing moved. A refusal or other non-arrival also reaches the harness block as moveToAsync <status> (superseded and stopped do not: re-sending a move is how you steer). Refused with nothing sent, as moveTo refuses them: a dead body that is not released (status dead) and a target nothing in view answers to (status unknown_target), each with a hint and no moveId." },
  { name: "stop", sig: "stop(): Promise<ActionResponse>", purpose: "Queue a movement stop; the in-flight moveTo resolves with status 'stopped'." },
  { name: "face", sig: "face(orientationOrPoint: number | { x, y }): Promise<FaceResponse>", purpose: "Turn in place toward an orientation (radians, 0 = east, counter-clockwise) or a point { x, y }. It takes no guid or name: to face a unit, pass its position, face({ x: unit.x, y: unit.y }). Refused with code moving while a move is running, stunned while stunned (a root does not stop a turn), and falling while the body falls." },
  { name: "setTarget", sig: "setTarget(target: GuidOrUnit): Promise<ActionResponse>", purpose: "Set the current target." },
  { name: "clearTarget", sig: "clearTarget(): Promise<ActionResponse>", purpose: "Clear the current target." },
  { name: "attackStart", sig: "attackStart(target: GuidOrUnit): Promise<ActionResponse>", purpose: "Start melee auto-attack. The server swings only while you are in melee range and facing the target, and nothing turns you automatically: face its position first, face({ x: unit.x, y: unit.y }). killTarget does both." },
  { name: "attackStop", sig: "attackStop(): Promise<ActionResponse>", purpose: "Stop melee auto-attack." },
  { name: "castSpell", sig: "castSpell(spellId, targetGuid?: GuidOrUnit, options?: { targetItem?, targetPoint? }): Promise<ActionResponse | CastPointRefusal | OpeningCastFailed>", purpose: "Cast a spell; no target means your selected target if the spell can be cast on it (attackStart selects the enemy it attacks); otherwise most friendly spells go to yourself, and a spell that needs an enemy is refused bad_targets. options.targetItem casts it on an item you wear or carry (its name, guid, or { bag, slot }; worn slots are bag 255, the main hand slot 15), e.g. Feed Pet: castSpell(6991, undefined, { targetItem: \"Tough Jerky\" }). options.targetPoint casts it at a point on the ground, { x, y, z } or a unit where it stands, e.g. castSpell(10, undefined, { targetPoint: { x, y, z } }); a point needs all three axes. An item you do not hold throws with nothing sent; a point without z, or a unit out of view, answers { ok: false, status: \"unknown_target\", hint } with nothing sent. Returns once dispatched: the outcome is an event, SMSG_SPELL_GO, or SMSG_CAST_FAILED / SMSG_SPELL_FAILURE with result and its name as reason. A failure is also reported in the harness block as castSpell <reason>, naming the spell and the target. Refused (the promise rejects, reported as castSpell dead or castSpell not_known) with nothing sent while you are dead or a ghost (save Stuck, spell 7355, which unstuck() sends), and for a spell id state.spells() does not list (the server ignores those without a word), unless the target is a game object or you are driving a vehicle or a charmed unit. Refused the same way (castSpell locked) for an Opening spell that asks no skill at an object flagged locked, which only its key or lockpicking opens. A cast at a door or button (Pick Lock, an Opening) is waited out instead: it resolves when the cast has ended, with open (the object's state now) and a note, or { ok: false, status: \"cast_failed\", reason, hint } when it was interrupted (moving cancels it) or refused; such a door closes again on its own after its autoCloseMs, which the result carries." },
  { name: "cancelCast", sig: "cancelCast(spellId): Promise<ActionResponse>", purpose: "Cancel a cast in progress." },
  { name: "interact", sig: "interact(target: GuidOrUnit): Promise<InteractResult>", purpose: "Use a gameobject — door, button, quest object (a chest, a herb and a vein are lootCorpse's). On a door or button it resolves with { ok: true, open, note, autoCloseMs }: its state after the use as the server sends it (a use opens a shut door or presses a button, shuts a door standing open, and changes nothing on one a use already holds) and its auto-close time in ms, after which it goes back on its own. A locked door or button is opened with its key when you carry one (bags or keyring), used on it as a client uses it, and the call resolves when the key's cast has ended (moving cancels it): { ok: true, key, open, note, autoCloseMs } with the door's state now, or cast_failed / refused with reason and hint. Without a key, { ok: false, status: \"locked\", keys, lockpick, hint } with nothing sent; or too_far (nothing sent) when the object is out of reach." },
  { name: "gossipHello", sig: "gossipHello(target: GuidOrUnit): Promise<ActionResponse>", purpose: "Open an NPC's gossip menu." },
  { name: "gossipSelect", sig: "gossipSelect(guid: GuidOrUnit, option: string | number, code?: string) | gossipSelect(guid, menuId, optionId, code?): Promise<ActionResponse>", purpose: "Choose a gossip option by visible text (from the last observed menu) or by numeric ids. An option the menu marks `coded` takes the typed text as `code`." },
  { name: "questList", sig: "questList(guid: GuidOrUnit): Promise<ActionResponse>", purpose: "Ask an NPC for its quest list." },
  { name: "questDetails", sig: "questDetails(guid: GuidOrUnit, questId): Promise<ActionResponse>", purpose: "Request a quest's text." },
  { name: "questAccept", sig: "questAccept(guid: GuidOrUnit, questId): Promise<ActionResponse>", purpose: "Accept a quest (prefer acceptQuestFrom, which confirms)." },
  { name: "questComplete", sig: "questComplete(guid: GuidOrUnit, questId): Promise<ActionResponse>", purpose: "Ask to complete a quest (prefer turnInQuest, which waits)." },
  { name: "questRequestReward", sig: "questRequestReward(guid: GuidOrUnit, questId): Promise<ActionResponse>", purpose: "The \"Continue\" on a completable request-items window: the server then completes the quest and sends the reward window (prefer turnInQuest, which does this)." },
  { name: "questChooseReward", sig: "questChooseReward(guid: GuidOrUnit, questId, rewardIndex?): Promise<ActionResponse>", purpose: "Choose a quest reward by index." },
  { name: "questAbandon", sig: "questAbandon(questId): Promise<ActionResponse>", purpose: "Abandon a quest from the log." },
  { name: "questQuery", sig: "questQuery(questId): Promise<ActionResponse>", purpose: "Fetch a quest template (title, objective text, required entries/counts) into state.quests; the SDK already does this for every quest entering the log." },
  { name: "questGiverStatusQuery", sig: "questGiverStatusQuery(guid?: GuidOrUnit): Promise<ActionResponse>", purpose: "Refresh the questgiver marker (state.units(...).questGiver) for one guid, or for everything in view when called with no guid; the SDK already does this on sight and on quest-log changes." },
  { name: "loot", sig: "loot(guid: GuidOrUnit): Promise<ActionResponse>", purpose: "Open the loot window on a corpse." },
  { name: "lootAll", sig: "lootAll(guid: GuidOrUnit): Promise<ActionResponse>", purpose: "Open and auto-loot; fire-and-forget (prefer lootCorpse, which waits)." },
  { name: "lootItem", sig: "lootItem(slot): Promise<ActionResponse>", purpose: "Store one loot slot into the bags." },
  { name: "lootMoney", sig: "lootMoney(): Promise<ActionResponse>", purpose: "Take the money from the open loot window." },
  { name: "lootRelease", sig: "lootRelease(guid: GuidOrUnit): Promise<ActionResponse>", purpose: "Close the loot window." },
  { name: "vendorList", sig: "vendorList(guid: GuidOrUnit): Promise<ActionResponse>", purpose: "Ask a vendor for its inventory list." },
  { name: "buyItem", sig: "buyItem(guid: GuidOrUnit, itemId, slot, count?): Promise<ActionResponse>", purpose: "Buy an item from a vendor (slot is the 1-based vendor slot)." },
  { name: "repairAll", sig: "repairAll(guid: GuidOrUnit, item?: ItemTargetRef, options?: { timeout? }): Promise<RepairAllResult>", purpose: "Repair everything at a repair vendor (an NPC with the repair role), or only `item` (its name, guid or { bag, slot }, worn or carried) when one is given; refused as no_repair, nothing sent, when the NPC's roles have no repair. Answers { cost, repaired, stillDamaged }: the copper it cost, the items back at full durability, and those the money did not cover (the server skips them without a message). `repairAll(guid, { timeout })` takes the options without an item." },
  { name: "useItem", sig: "useItem(bagOrName: number | string, slot?, targetGuid?: GuidOrUnit, options?: { glyphSlot?, targetItem?, targetPoint? }): Promise<UseItemResult>", purpose: "Use a bag item's on-use effect; the item is its bag/slot or its name, a key on the keyring included (with a name, the next argument is the target guid). For a glyph, glyphSlot (0-5, default 0) is the slot it goes into. targetItem and targetPoint aim the item's spell at another item or a point on the ground, as castSpell's options do. Returns once the server answers the item's cast: the ack when it starts, cast_failed with reason and hint when the server refuses it before it begins (not_ready: a cooldown still running, the item's or the global one; state.cooldowns() has it), or refused with hint when the item itself is refused, or quest_refused for a quest-start item, or unknown_target for a targetPoint without z or a unit out of view (nothing sent). An item that opens for loot (a clam, a satchel, a lockbox) is opened and emptied as lootCorpse empties a corpse: looted, none_stored or empty with what entered the bags, or refused with hint (a locked lockbox). An interruption after the start arrives as events, except at a door or button: an item aimed at one (a key at its door) is waited out as interact waits a carried key, { ok: true, open, note, autoCloseMs } with the door's state after the cast, or cast_failed / refused with reason and hint." },
  { name: "destroyItem", sig: "destroyItem(bagOrName: number | string, slot?, count?): Promise<ActionResponse>", purpose: "Destroy a bag item by bag/slot or by name (with a name, the next argument is the count); omit count to destroy the whole stack." },
  { name: "repop", sig: "repop(): Promise<ActionResponse>", purpose: "Release the spirit while dead." },
  { name: "reclaimCorpse", sig: "reclaimCorpse(guid?: GuidOrUnit, options?: ReclaimCorpseOptions): Promise<ReclaimCorpseResult>", purpose: "Wait out the server's corpse reclaim delay, reclaim, and report the verdict: reclaimed / not_reclaimed / unconfirmed. The reclaim range (39y) counts height, as the server measures it. The options are the second argument: reclaimCorpse(undefined, { timeout }). A reclaimed result carries a note naming the creatures within 20y of the corpse, when there are any." },
  { name: "reclaimCorpseAsync", sig: "reclaimCorpseAsync(guid?: GuidOrUnit): Promise<ActionResponse>", purpose: "CMSG_RECLAIM_CORPSE, dispatch only. Prefer reclaimCorpse." },
  { name: "spiritHealerActivate", sig: "spiritHealerActivate(guid: GuidOrUnit, options?): Promise<SpiritHealerResult>", purpose: "Resurrect at a graveyard spirit healer (durability cost, resurrection sickness) and wait for it: resurrected, with your position, zone and area (the server moves you to the graveyard nearest your corpse when that is not the one nearest you), unconfirmed with the distance and a hint (the server ignores it silently outside interact range), or too_far (nothing sent) when the healer is out of reach." },
  { name: "trainerListAsync", sig: "trainerListAsync(guid: GuidOrUnit): Promise<ActionResponse>", purpose: "Ask a trainer for its list without waiting (prefer trainerList)." },
  { name: "trainerBuySpellAsync", sig: "trainerBuySpellAsync(guid: GuidOrUnit, spellId): Promise<ActionResponse>", purpose: "Buy a spell without waiting (prefer buySpell)." },
  { name: "learnTalentAsync", sig: "learnTalentAsync(talentId, rank): Promise<ActionResponse>", purpose: "Spend a talent point without waiting (prefer learnTalent)." },
  { name: "talentTreeAsync", sig: "talentTreeAsync(): Promise<ActionResponse>", purpose: "Ask for the class talent tree without waiting for the WB_TALENT_TREE answer (prefer queryTalentTree)." },
  { name: "petAttack", sig: "petAttack(target: GuidOrUnit): Promise<PetActionResult>", purpose: "Order the pet (state.pet()) to attack a unit; sent is an ack and the server's refusal arrives as SMSG_PET_ACTION_FEEDBACK, while no_pet means nothing was sent." },
  { name: "petFollow", sig: "petFollow(): Promise<PetActionResult>", purpose: "Order the pet to follow you." },
  { name: "petStay", sig: "petStay(): Promise<PetActionResult>", purpose: "Order the pet to stay where it is." },
  { name: "petReact", sig: "petReact(reaction: \"passive\" | \"defensive\" | \"aggressive\"): Promise<PetActionResult>", purpose: "Set the pet's react state (case-insensitive); anything else is unknown_reaction." },
  { name: "petCast", sig: "petCast(spellNameOrId, target?: GuidOrUnit | { x, y, z }): Promise<PetActionResult>", purpose: "Have the pet, or the vehicle or possessed unit you control (state.pet() is its bar), cast one of its own spells (state.pet().spells, by name or by id) at a unit, at a ground point (a cannon's shot: CMSG_PET_CAST_SPELL with the point) or at nothing; the server's refusal arrives as SMSG_PET_CAST_FAILED, while unknown_spell / ambiguous_spell / passive_spell mean nothing was sent." },
  { name: "petDismiss", sig: "petDismiss(): Promise<PetActionResult>", purpose: "Send the pet away: a hunter casts Dismiss Pet (the pet can be called back), any other pet is abandoned (a demon or temporary summon just goes). state.pet() is undefined once the bar is removed." },
  { name: "declineGroupInvite", sig: "declineGroupInvite(): Promise<RawActionResponse>", purpose: "Decline the pending invitation." },
  { name: "raw", sig: "raw(opcode: string, payload?: hex | Uint8Array | RawField[]): Promise<RawActionResponse>", purpose: "Escape hatch: send one allowlisted CMSG_* opcode with a body you build — a field list like [{ u32: 5 }, { guid: unit.guid }, { cstring: \"x\" }] is packed little-endian for you; field kinds are u8, u16, u32, i32, f32, u64 (decimal string), guid, packedGuid, cstring (NUL-terminated) and bytes (hex). The allowlist is the module's — ordinary client opcodes no sdk method sends (committing previewed talents (learnTalent sends CMSG_LEARN_TALENT for a single one), the other chat types and emotes, item moves and buyback, cancelling an aura, channel or auto-repeat, sheathing, stand state, declining a resurrection, taxi node status); an opcode off it is refused as opcode_not_allowed with a hint, nothing sent. The answer arrives on sdk.events only if its opcode is whitelisted there." },
];

// ---------------------------------------------------------------- state rows

/**
 * State reads, accessed as `state.<name>` (aliased as `state` in a snippet, or
 * `sdk.state`). Getters are plain properties (`state.xp`); the rest are methods.
 * Every field is `undefined` until an event carried it — undefined means
 * unobserved, never zero.
 */
const STATE_ROWS: readonly Row[] = [
  { name: "units", sig: "state.units(filter?: UnitFilter): UnitView[]", purpose: "Scan nearby objects, nearest first; filter by entry, name (string | RegExp), type (\"unit\", \"player\", \"gameObject\" or \"corpse\"; \"creature\" reads as \"unit\"), alive (true: a unit or player whose health was seen above 0; false: one whose health was seen at 0), maxDistance, npc (true keeps NPCs with any npc flag, false drops them — a filter key only: rows carry roles, never an npc field), role (an NPC role word or a list: \"questGiver\", \"vendor\", \"repair\", \"trainer\", \"flightMaster\", \"innkeeper\", \"spiritHealer\", \"banker\", \"auctioneer\", …), questGiver (the observed marker name: \"available\" offers a quest, \"reward\" takes a turn-in now, \"incomplete\" ends a quest not yet done; true means any marker but \"none\"). Rows carry roles (the NPC's role words from its npc flags — what it is for, never what to do; empty for non-NPCs) and questGiver / questGiverStatus; creatures carry rank (normal, elite, rareelite, worldboss or rare) once their query has answered; units and players carry reaction (\"hostile\", \"neutral\" or \"friendly\": how it regards you, the colour a client gives its name; undefined until known), sitting (drawn seated) and shapeshiftForm (the form's name — \"cat\", \"bear\", \"ghostWolf\", … — undefined in no form); a player's corpse is a row of type \"corpse\" with dead: true, one per player, and only while it is a corpse: bones (what it turns to once its owner is alive again or has died again) are not rows; game objects are named (\"Mailbox\", \"Subway\") and carry goType (door, chest, mailbox, transport, …), a door or button carries open (true while it stands open or pressed, the state the server sends every client in range; interact on an open door shuts it, unless an earlier use still holds it open, when nothing changes), and a transport carries docked (true while the car sits at a platform). A game object whose lock asks a skill carries requiresSkill ({ name, value }: Herbalism on a herb, Mining on a vein), and a fishing bobber hooked (true for the few seconds a fish is on it: interact with it then, and lootCorpse takes the catch)." },
  {
    name: "closest",
    sig: "state.closest(filter?): UnitView | undefined",
    purpose:
      "The nearest object by distance, as its units() row — the same flat object state.units(filter) returns, distance included (.name, .distance, .x; npc is a filter key, never a field) — or undefined when nothing matches or your own position is unobserved. `filter` is a units() criteria object ({ entry, name, type, alive, maxDistance, npc, role, questGiver }) or a predicate over the raw object nearbyUnits() gives.",
  },
  { name: "nearbyUnits", sig: "state.nearbyUnits(): NearbyObject[]", purpose: "The raw nearby objects (state.units gives flat plain objects instead)." },
  { name: "creaturesByEntry", sig: "state.creaturesByEntry(entry): NearbyObject[]", purpose: "Nearby creatures with a given template entry id." },
  { name: "bag", sig: "state.bag(): BagContents", purpose: "The whole carried inventory — backpack plus worn bags — as { items: [{ bag, slot, guid, itemId, name, count, quality?, stats?, suffix?, enchants? }], freeSlots, totalSlots, bags: [{ slot, numSlots, name }], keyring }; each item's bag/slot is what the item actions take. keyring lists the keys on the keyring, rows like items' at bag 255, slots 86-117 (useItem takes them, or a key's name), outside items and the slot counts. name includes any suffix (\"Sentry's Leggings of the Bear\"); stats are the tooltip's (template plus suffix) and enchants its green lines (\"+5 Stamina\")." },
  { name: "quest", sig: "state.quest(questId): QuestLogEntry | undefined", purpose: "One quest-log entry by id: questId, title, complete bit, counts, and objectives: [{ kind: \"kill\"|\"interact\"|\"collect\"|\"event\"|\"explore\", entry, text, required, have, done }] (objectives/title are undefined until the quest template answer has arrived, usually within a second of accepting)." },
  { name: "questLog", sig: "get state.questLog: QuestLogEntry[]", purpose: "All quest-log entries. Where each one's objectives and turn-in are on the map: sdk.questAreas()." },
  { name: "lastTaxiNodes", sig: "state.lastTaxiNodes(guid): TaxiWindow | undefined", purpose: "The flight master window last observed for a guid: current node and known (visited) nodes, each { nodeId, name, map, x, y, z } — the position the client's flight map draws the node at, in moveTo's frame — and the taximask verbatim (what activateTaxi resolves against)." },
  { name: "lastGossip", sig: "state.lastGossip(guid): GossipMenu | undefined", purpose: "The gossip menu last observed open for a guid (what gossipSelect-by-text resolves against)." },
  { name: "lastVendorList", sig: "state.lastVendorList(guid): VendorWindow | undefined", purpose: "The stock last observed for a vendor: { items: [{ slot (1-based, what buyItem takes), itemId, price (discounted copper), buyCount, leftInStock (-1 unlimited), extendedCost }], emptyReason, seq, ts }. Last observed, not open: nothing closes a vendor frame." },
  { name: "lastTrainerList", sig: "state.lastTrainerList(guid): TrainerWindow | undefined", purpose: "The teaching list last observed for a trainer: { trainerType, spells: [{ spellId, state (0 available, 1 unavailable, 2 known), cost, reqLevel, reqSkill, reqSkillValue }], greeting, seq, ts }. Raw rows; trainerList(npcGuid) asks and adds learnable/affordable." },
  { name: "lastLoot", sig: "state.lastLoot(): LootWindow | undefined", purpose: "The open loot window: { guid, lootType, gold, items: [{ slot (what lootItem takes), itemId, count, slotType }], seq, ts }. Taken slots and taken gold leave it; the release closes it." },
  { name: "aurasOf", sig: "state.aurasOf(guid): AuraEntry[]", purpose: "Observed auras on a unit, by slot: { spellId, name, flags, stacks, maxDuration, duration, expiresAt, ts } — duration is the ms left at ts and does not count down; expiresAt (epoch ms, ts + duration) is when it runs out, when the aura shows a timer. Your own buffs and debuffs: state.aurasOf(state.self.guid)." },
  { name: "spells", sig: "state.spells(): KnownSpell[]", purpose: "The spellbook the server served: [{ spellId, rank, name, recipe? }] for every spell the character knows (empty until login's SMSG_INITIAL_SPELLS; kept current by learned/removed/superseded events). The highest rank of each spell you can cast comes first, then passives and the rest, then the lower ranks. recipe, on a spell that uses or makes something: { reagents: [{ itemId, name, count, have }], tools, near (the object to stand by), creates, skillId, yellowAt, grayAt }. An item not seen yet has no name: state.spell(id) asks the server for that recipe's, and they are there on the next read. A profession's book is long: filter before printing." },
  { name: "spell", sig: "state.spell(spellId): KnownSpell | undefined", purpose: "One spellbook row by id; undefined means the character does not know that spell." },
  { name: "cooldowns", sig: "state.cooldowns(now?): SpellCooldown[]", purpose: "Everything on cooldown, as your action bar shows it: [{ spellId, readyAt (epoch ms; Infinity, printed as null, while the cooldown waits for the spell's effect or the fight to end), cooldownMs, itemId? (an item's use), gcd? }]. A spell not listed is off cooldown. After a cast the global cooldown lists every spell it holds back, last and with gcd: true." },
  { name: "talents", sig: "state.talents(): TalentState | undefined", purpose: "Last SMSG_TALENTS_INFO: { unspentPoints, activeSpec, specCount, talents: [{ talentId, rank (0-based) }], glyphs: [{ slot, glyphId, spellId, name }] } — glyphId 0 is an empty slot, and slot is what useItem's glyphSlot names." },
  { name: "talentTree", sig: "state.talentTree(): TalentTree | undefined", purpose: "The class talent frame last answered by queryTalentTree, with pointsSpent per talent merged from the latest SMSG_TALENTS_INFO; undefined until queried." },
  { name: "skills", sig: "state.skills(): SkillLine[]", purpose: "The skill pane: [{ skillId, name, value, max, tempBonus, permBonus }] for every skill line the character has (weapons, armor, professions, languages), from the self update fields." },
  { name: "skill", sig: "state.skill(idOrName): SkillLine | undefined", purpose: "One skill line by id or name; undefined when the character lacks it, and also when the name is ambiguous — a read has no way to refuse." },
  { name: "reputation", sig: "state.reputation(): ReputationEntry[]", purpose: "The reputation pane: [{ factionId, name, standing, base, reputation, rank: \"Hated\"…\"Exalted\", visible, atWar }] from login's SMSG_INITIALIZE_FACTIONS and every SMSG_SET_FACTION_STANDING since; visible factions first." },
  { name: "reputationWith", sig: "state.reputationWith(factionIdOrName): ReputationEntry | undefined", purpose: "One reputation row by faction id or name; undefined when there is none or the name is ambiguous." },
  { name: "pet", sig: "state.pet(): PetState | undefined", purpose: "The pet frame: { guid, name, creatureName, level, health, maxHealth, power, maxPower, dead, inView, reaction: \"passive\"|\"defensive\"|\"aggressive\", command: \"stay\"|\"follow\"|\"attack\", actionBar, spells: [{ spellId, name, rank, autocast, passive }], cooldowns (the pet's own, as in state.cooldowns()) }; undefined when there is no pet (none summoned, or its bar was removed)." },
  { name: "petSpell", sig: "state.petSpell(idOrName): PetSpellEntry | undefined", purpose: "One of the pet's spells by id or name; undefined when there is none or the name is ambiguous." },
  { name: "group", sig: "state.group(): GroupState | undefined", purpose: "The party: { inGroup, raid, subGroup (yours, 0-7; in a raid the members sharing it are your party), leaderGuid, leaderName, leader (you), members: [{ guid, name, online, subGroup, leader, assistant, inView, stats }], pendingInvite: { inviterName }, lastResult: { operation, name, result, text }, lastDecline }; undefined until any group packet. inView: the member's unit is in units(), which has its current health and position. stats: the party frame the server sends only while the member is out of sight (SMSG_PARTY_MEMBER_STATS), { online, dead, ghost, afk, dnd, health, maxHealth, powerType, power, maxPower, level, zone: { id, name }, position: { x, y } (no map), auras, asOf }, each field the last value a packet carried; undefined until one arrived." },
  { name: "mailbox", sig: "state.mailbox(): MailboxState | undefined", purpose: "The mailbox: { guid (the open mailbox), mails: [{ mailId, senderName, subject, body, money, cod, read, daysLeft, items }], total, newMail, lastResult: { action, result, text } }; undefined until any mail packet. A mail from the auction house also has auction: { kind: \"outbid\" | \"won\" | \"sold\" | \"expired\" | \"bidder_refund\" | \"cancelled\" | \"sale_pending\", auctionId, itemId, count, bid, buyout, deposit, cut }." },
  { name: "auctionHouse", sig: "state.auctionHouse(): AuctionHouseState | undefined", purpose: "The auction house last opened: { guid, house, depositPercent, cutPercent, notices: [{ kind: \"outbid\" | \"won\" | \"sold\" | \"expired\", auctionId, itemId, name, bid, seq, ts }] (what the house told you while online, newest last) }; undefined until any auction packet." },
  { name: "arena", sig: "state.arena(): ArenaState | undefined", purpose: "Your arena queue or match: { phase: \"none\" | \"waiting\" | \"invited\" | \"preparing\" | \"in_progress\" | \"ended\", size, rated, map: { id, name }, waitedSeconds, averageWaitSeconds, inviteSecondsLeft, side: \"gold\" | \"green\", startsInSeconds (until the gates open), elapsedSeconds (since they did), closesInSeconds (after the end, until everyone is sent back), result }, each field undefined outside its phase. result is the last match that ended while you were in it: { winner, won, scoreboard: [{ guid, name, side, you, killingBlows, damage, healing }] }, kept after you leave. The other side reads reaction \"hostile\" whatever its faction, and a player who released reads dead. Undefined until any arena packet." },
  { name: "bank", sig: "state.bank(): BankContents", purpose: "The bank: { guid (the banker the frame was opened at), items: [{ bag (255 for the main bank, else the bank bag's slot 67-73), slot, guid, itemId, name, count }], bags, freeSlots, totalSlots }; the slots are known from login, moving items needs openBank." },
  { name: "buyback", sig: "state.buyback(): BuybackItem[]", purpose: "The vendor buyback tab: [{ slot (74-85), guid, itemId, name, count, price (copper) }], what you sold and can buy back with raw CMSG_BUYBACK_ITEM [{ guid: vendor }, { u32: slot }] at a vendor; empty until a sale." },
  { name: "pendingResurrect", sig: "get state.pendingResurrect: PendingResurrect | undefined", purpose: "The resurrection offered to you while dead: { casterGuid, casterName, sickness (accepting brings resurrection sickness), seq, ts }; undefined when none is pending, and again once you are alive." },
  { name: "pendingRolls", sig: "state.pendingRolls(): PendingRoll[]", purpose: "The open group-loot roll frames: [{ rollGuid, itemId, name, quality, count, allowed: [\"need\"|\"greed\"|\"disenchant\"|\"pass\"], deadline }]; empty when nothing is up for a roll. A frame opening also reaches the harness block as lootRoll open, with the call that votes on it." },
  { name: "itemTexts", sig: "state.itemTexts(): ItemText[]", purpose: "The text of every carried item read so far: [{ guid, itemId, name, pages, complete }]." },
  { name: "trade", sig: "state.trade(): TradeState | undefined", purpose: "The trade window: { status, statusText, open, traderGuid, mine: { money, items }, theirs: { money, items } }; undefined until any trade packet. Trading is raw opcodes, in this order. You send CMSG_INITIATE_TRADE [{ guid }]; a successful one answers you nothing, and a second while it is pending is dropped without a word. Status 0 (busy) means that player is already in a trade, pending or open, or is you. The other player sees status 1 (begin trade, traderGuid you) and opens the window with CMSG_BEGIN_TRADE (no body); both then see 2 (window open), traderGuid set and both sides empty. Each side places items with CMSG_SET_TRADE_ITEM [{ u8: tradeSlot 0-5 }, { u8: bag }, { u8: slot }] (bag and slot as state.bag() lists them) and gold with CMSG_SET_TRADE_GOLD [{ u32: copper }]: mine is what you placed, theirs what the server shows of the other side. Every change clears both accepts (status 7), so send CMSG_ACCEPT_TRADE [{ u32: 1 }] after the last change; status 4 means the other side accepted, 8 (trade complete) that both did. open goes false on a cancel (3), a completion (8) or another close, which empties both sides." },
  { name: "nameOf", sig: "state.nameOf(guid): string | undefined", purpose: "The name for a guid, if a name query ever returned one." },
  { name: "snapshot", sig: "state.snapshot(): StateSnapshot", purpose: "A frozen plain-object copy of the whole cache." },
  { name: "target", sig: "get state.target: NearbyObject | undefined", purpose: "The object our own target points at, when it is also in view." },
  { name: "xp", sig: "get state.xp: Observed<number> | undefined", purpose: "Current experience (read .value)." },
  { name: "nextLevelXp", sig: "get state.nextLevelXp: Observed<number> | undefined", purpose: "Experience needed for the next level (read .value)." },
  { name: "money", sig: "get state.money: Observed<number> | undefined", purpose: "Money in copper (read .value)." },
  { name: "inventory", sig: "get state.inventory: InventoryItem[]", purpose: "All observed inventory slots by raw slot id; equipment is `slot < 19` (worn bags 19-22), bag() is the carried view. An item with a maximum durability carries durability { current, max }; current 0 is broken (no stats, and a broken weapon does not count for a spell that needs one)." },
  { name: "chat", sig: "get state.chat: readonly ChatEntry[]", purpose: "The retained chat tail, oldest first: { type, senderGuid, senderName?, channelName?, message, achievementId?, seq, ts }. senderName is the packet's own for creature speech (an NPC's say/yell/emote/whisper), else the player sender's name once a name query has answered. Type 9 is the echo of your own whisper: its sender fields name the recipient." },
  { name: "notifications", sig: "get state.notifications: readonly NotificationEntry[]", purpose: "The retained notification tail." },
  { name: "gaps", sig: "get state.gaps: readonly GapRecord[]", purpose: "Observed gaps in the event stream." },
  { name: "anomalies", sig: "get state.anomalies: readonly Anomaly[]", purpose: "Things the stream said that the cache could not reconcile." },
  { name: "questCompletions", sig: "get state.questCompletions: readonly QuestCompletion[]", purpose: "Observed quest completions." },
  { name: "questsCompleted", sig: "get state.questsCompleted: number", purpose: "Count of observed quest completions." },
];

/**
 * StateCache prototype members that are internal plumbing (event folding, seed)
 * — deliberately undocumented. `self` and `nearby` are instance fields, not on
 * the prototype, so they are described in prose in the state section, not here.
 */
const STATE_INTERNAL = new Set([
  "bookSpell",
  "unnamedRecipeItems",
  "carriedCounts",
  "knownSpell",
  "spellFocusName",
  "heldRanksOf",
  "namedChat",
  "namedChatEntry",
  "addAchievement",
  "closeRoll",
  "mailboxOpened",
  "arenaSlotData",
  "arenaResult",
  "auctionRowOf",
  "auctionListed",
  "auctionPatch",
  "auctionNotice",
  "petCommanded",
  "tradeSent",
  "apply",
  "applyQuestGiverStatus",
  "questObjectives",
  "questIdsInLog",
  "publishRunes",
  "characterStats",
  "carriedItems",
  "timersOf",
  "seedSelf",
  "adoptOwnCharacter",
  "applyCreate",
  "applySelfPosition",
  "applySelfPoint",
  "placeGraveyard",
  "applySelfSpline",
  "publishTaxiEta",
  "endSelfSpline",
  "onOwnSpline",
  "selfPositionAt",
  "followOwnSpline",
  "setOwnSwimFlag",
  "applyUpdateBlock",
  "bagRow",
  "keyringRows",
  "reactionReader",
  "itemInstance",
  "walkContainer",
  "deriveGauges",
  "evictOnMapChange",
  "foldMap",
  "forget",
  "forgetAllNearby",
  "forgetQuestGiverMarkers",
  "redateQuestGiverMarkerInputs",
  "isSelfGuid",
  "joinName",
  "mergeFields",
  "rebuildAchievements",
  "noteAchievementName",
  "upsertNearby",
  "foldFactionRow",
  "foldGroupList",
  "foldTradeStatus",
  "foldPartyMemberStats",
  "groupPatch",
  "mailPatch",
]);

// ---------------------------------------------------------------- event rows

/** The event stream, accessed as `sdk.events` (aliased as `events` in a snippet). */
const EVENT_ROWS: readonly Row[] = [
  { name: "on", sig: "events.on(opcode, fn): Unsubscribe", purpose: "Subscribe to an SMSG_* opcode; returns a function that unsubscribes." },
  { name: "off", sig: "events.off(opcode, fn): boolean", purpose: "Remove a handler added with on() (or once()) for that opcode; returns whether one was found. Removing something already gone is a no-op. For onAny(), call the unsubscribe it returned." },
  { name: "onAny", sig: "events.onAny(fn): Unsubscribe", purpose: "Subscribe to every event." },
  { name: "once", sig: "events.once(opcode, fn): Unsubscribe", purpose: "Subscribe to the next single event of an opcode." },
  { name: "waitFor", sig: "events.waitFor(predicate, options?): Promise<StreamEvent>", purpose: "Wait for the next event satisfying a predicate; throws EventTimeoutError on timeout, EventAbortedError if options.signal (or the client default) fires." },
  { name: "waitForOpcode", sig: "events.waitForOpcode(opcode, { timeout: ms }): Promise<StreamEvent>", purpose: "Wait for the next event of a given opcode." },
  { name: "recent", sig: "events.recent(n?): StreamEvent[]", purpose: "The most recent buffered events, newest last. The party frame packets (SMSG_PARTY_MEMBER_STATS, _FULL) are not buffered: state.group() keeps their values, and on() and waitFor() see them as they arrive." },
  { name: "connected", sig: "get events.connected: boolean", purpose: "Whether the event socket is open." },
];

/** EventStream prototype members that are internal plumbing, deliberately undocumented. */
const EVENT_INTERNAL = new Set([
  "connect",
  "close",
  "emit",
  "ingest",
  "openSocket",
  "scheduleReconnect",
  "clearOpenTimer",
  "attemptOpened",
  "attemptFailed",
  "rejectConnectWaiters",
  "advanceEpoch",
  "epoch",
  "gaps",
]);

// ----------------------------------------------------------- drift checking

/** Public own members of a prototype (excludes the constructor). */
function prototypeMembers(proto: object): string[] {
  return Object.getOwnPropertyNames(proto).filter((n) => n !== "constructor");
}

/**
 * Fail loudly if the documented rows and the live prototype disagree, in either
 * direction. This is what keeps API.md from advertising a method that does not
 * exist and from silently omitting one that does.
 */
function checkDrift(label: string, proto: object, documented: readonly Row[], internal: ReadonlySet<string>): void {
  const live = new Set(prototypeMembers(proto));
  const docNames = new Set(documented.map((r) => r.name));

  const invented = [...docNames].filter((n) => !live.has(n)).sort();
  if (invented.length > 0) {
    throw new Error(`${label}: documented member(s) not on the prototype (invented or renamed): ${invented.join(", ")}`);
  }
  const undocumented = [...live].filter((n) => !docNames.has(n) && !internal.has(n)).sort();
  if (undocumented.length > 0) {
    throw new Error(
      `${label}: public member(s) neither documented nor listed internal: ${undocumented.join(", ")} ` +
        `— add a row to the generator or list it as internal.`,
    );
  }
  const staleInternal = [...internal].filter((n) => !live.has(n)).sort();
  if (staleInternal.length > 0) {
    throw new Error(`${label}: internal list names member(s) not on the prototype: ${staleInternal.join(", ")}`);
  }
}

// -------------------------------------------------------------- rendering

function table(rows: readonly Row[]): string {
  const lines = ["| Method | Signature | Purpose |", "| --- | --- | --- |"];
  for (const r of rows) {
    lines.push(`| \`${r.name}\` | \`${r.sig}\` | ${r.purpose} |`);
  }
  return lines.join("\n");
}

function render(): string {
  const errorCodes = [...KNOWN_ERROR_CODES].sort().map((c) => `\`${c}\``).join(", ");
  const trainerStates = Object.entries(TRAINER_SPELL_STATE)
    .map(([k, v]) => `\`${k}\` = ${v}`)
    .join(", ");

  return `<!-- AUTO-GENERATED by sdk/generate-api-docs.ts — DO NOT EDIT. Run \`bun run docs:api\` to regenerate. -->

# SDK reference

The exact call surface of the SDK your snippets program against, generated from
the public \`WrathClient\` and \`StateCache\`. Every method here exists; nothing
else does. There is **no** \`killNearest\`, \`goTo\`, \`navigate\`, \`trainSkill\`, or
skill-specific porcelain — do not invent methods. Gathering, crafting and
talking to NPCs go through \`lootCorpse\`, \`interact\`, \`gossipHello\`, \`gossipSelect\`, \`useItem\`, and
\`castSpell\`. This file is larger than one snippet result, so read it in parts:
with \`read_file\` where it is served, a range of lines at a time
(\`read_file({ path: "API.md", offset: 1, limit: 200 })\`), or in a snippet one
\`## \` section or the lines filtered by name.

**Guids** are opaque decimal strings. Compare with \`===\`, use them as Map keys
and in template literals, and \`JSON.stringify\` them freely; get them from
\`state.units(...)\`, \`state.closest(...)\`, or event data. Never a number.

**Timeouts are milliseconds.** Every \`timeout\` option, on every call that
takes one, is in ms: \`{ timeout: 20000 }\` is 20s.

**Throw vs value.** A transport or request error always throws
(\`WrathTransportError\`, \`WrathRequestError\`), and so does the *absence* of an
outcome (\`EventTimeoutError\` — no result arrived within the timeout;
\`EventAbortedError\` — the wait was cancelled by its abort signal). Anything
the *game* decided is a returned value, not an exception: helpers return a
discriminated union with an \`ok\` boolean and a \`status\`, so \`if (!result.ok)\`
handles the normal failures (\`target_off_mesh\`, \`buy_failed\`, \`not_complete\`) without a
\`try\`. So: \`try\`/\`catch\` guards a broken or unanswered call; \`if (!ok)\` reads a
game answer you asked for.

**Two tiers.** A **helper** waits for the game's verdict and returns it. A **raw
action** is one opcode acknowledged over HTTP; its outcome arrives later on the
event stream (\`sdk.events\`). The tier is about where the outcome lands, not
about the argument type: every call that takes a guid takes a unit object or a
name in view just the same. Endpoints (session, health) return their HTTP
answer directly.

**Names are referents.** Anywhere a guid is taken — helpers, raw actions, and a
\`{ guid }\` / \`{ packedGuid }\` field inside a \`raw()\` payload — you may instead
pass the name of something you can currently see, exactly as a player points at
things by name. Resolution ignores case, spacing and apostrophes, then takes an
exact name, else a unique substring, else a unique near-miss (one typo, two in a
name of eight characters or more). One match acts; nothing matching, or two
things matching, refuses and lists what is in view — the SDK never picks between
referents. When the match was not exact the answer carries
\`resolved: { input, name, guid }\` so you can see what you acted on. Items work
the same way in place of a bag number (\`equipItem("Bronze Axe")\`), against what
you carry; to \`useItem\` and \`equipItem\` several stacks of one item are one
match, and the first in \`state.bag()\` order acts. Guids and opcode names are
never fuzzed.

**Quests in the world.** \`questAreas()\` asks the server where the quests in
your log want you: the areas (quest POIs) a client's world map shades for each
objective and for the turn-in. \`state.units({ questGiver: true })\` lists the
NPCs in view that have a quest to give or take. An objective that asks you to
visit, find or explore a place is credited by an areatrigger, and an
areatrigger fires by itself the moment the character enters its volume — on a
walk, on a flown leg (\`{ fly: true }\`), aboard a transport, where a teleport
lands — as it does for a client. Going there is the whole of it: no call sends
one. Only a taxi flight passes through without firing any.

## Session & connection

In a snippet, \`await connect()\` (no arguments) opens the event stream on the
pre-constructed \`sdk\` client; call it once before \`createSession\`. It is a
no-op while the stream is open, and reopens it once it is not — after a drop the
reconnect ladder gave up on, or after something called \`close()\` — so the events
missed in between arrive as one \`stream_gap\` and \`state\` is current again from
the next packets on. A session the module no longer has is a refusal, not a
reopen. (The library form \`connect(options)\` is for host code. In a snippet,
\`sdk\` is the only client: it holds the session credential, which cannot be read
off it, and a client you construct yourself cannot reach the module. If you
overwrite \`sdk\`, read it again — it is still there; \`connect()\` reopens the
stream.) Then, on the client:

${table(CLIENT_ENDPOINTS)}

## Helpers (wait for a game verdict)

${table(CLIENT_HELPERS)}

## Raw actions (HTTP ack; outcome arrives as an event)

${table(CLIENT_RAW)}

## State reads (\`state.*\`)

\`state\` (alias for \`sdk.state\`) is a cache folded from events. \`state.self\`
(guid, name, level, position, zone and area — \`{ id, name }\`, the game's own
zone/subzone as the client names them on screen, e.g. "Elwynn Forest" /
"Northshire Valley" — map — \`{ id, name, instanceType }\`, e.g. \`{ id: 36,
name: "Deadmines", instanceType: "party" }\`, instanceType being "none" in the
open world, "party" in a dungeon, "raid", "pvp" or "arena" — portals —
the dungeon entrances and exits in view, \`[{ triggerId, map, x, y, z, to: { id,
name, instanceType } }]\`, each the centre of the portal and the map it leads
to; walking into one takes you through — graveyard — where the spirit was
released, \`{ map, x, y, z, zone?, area? }\`, zone and area named once you have
stood there — corpse — where your body lies while dead, \`{ map, x, y, z,
source, instanceMap? }\`, source "corpse_query" (the server's answer, the
marker a client draws) or "death_spot" (where you died, until that answer
lands), instanceMap present when the corpse is inside a dungeon and x, y, z are
its entrance; undefined while alive — casting — your own cast in progress, \`{ spellId, name, endsAt }\`
(endsAt epoch ms), from its SMSG_SPELL_START until its SMSG_SPELL_GO or
SMSG_SPELL_FAILURE, the cast bar a client draws, endsAt moving back on a
SMSG_SPELL_DELAYED pushback; a channel shows in
channeling, \`{ spellId, name, endsAt, targetGuid }\`, from its MSG_CHANNEL_START
until its end — comboPoints — \`{ points, targetGuid }\` — runes — a Death
Knight's six, \`[{ index, type, ready }]\`, ready as of your last cast that
spent runes (they refill on their own and no packet says when) — totems —
\`[{ slot, element, guid, spellId, name, expiresAt }]\`, slot being what raw
CMSG_TOTEM_DESTROYED takes — mirrorTimers — the breath, fatigue and fire bars,
\`[{ type, value, max, scale, ts }]\`, value the ms left at ts — proficiency —
\`{ weaponMask, armorMask }\`, bit n being the item subclass n you can use —
standState, sitting and shapeshiftForm — \`{ id, name }\`, \`true\` while
seated, \`{ id, name }\` with name "none" out of form — stats — the character
sheet, \`{ strength, agility, stamina, intellect, spirit, armor, resistances,
attackPower, rangedAttackPower, critPct, rangedCritPct, spellCritPct, blockPct,
dodgePct, parryPct }\` — restedXp — health,
targetGuid, mounted — \`state.self.mounted.value\` is true while you ride a
mount, a flight path included (\`sdk.dismount()\` gets off) — canFly and
airborne — \`true\` when the server has said you can fly here (\`moveTo(p, {
fly: true })\` needs it) and while you hover in the air after a flight — ghost:
\`state.self.ghost.value\` is true while your released
spirit walks as a ghost, whose health reads 1, not 0 — and dead, the one plain
boolean: \`state.self.dead\` (no \`.value\`; \`state.self.dead.value\` is always
undefined) is true while you are dead, as an unreleased corpse or as a ghost,
and false otherwise, unread health included) and \`state.nearby\` (a
Map keyed by guid) are plain properties; the members below are getters and
methods.
Observed fields are wrapped as \`{ value, seq, ts }\` — read \`.value\`. Every field
is \`undefined\` until an event carried it; \`undefined\` means unobserved, never
zero.

${table(STATE_ROWS)}

## Events (\`sdk.events\`)

Events are the server's \`SMSG_*\` packets as JSON, plus a few \`WB_*\` events for
what a client knows locally: \`WB_MOVE_RESULT\` / \`WB_MOVE_PROGRESS\` (own moves),
\`WB_AREA\` (\`{ mapId, mapName, instanceType, zoneId, zoneName, areaId, areaName }\` on
login and whenever the zone or subzone changes, by foot, teleport or transfer —
what \`state.self.zone\` / \`state.self.area\` / \`state.self.map\` are folded from;
instanceType is the map's code, 0 open world, 1 dungeon, 2 raid, 3 battleground, 4 arena),
\`WB_PORTALS\` (\`{ mapId, portals }\`, the whole set of portals in view each time it
changes — what \`state.self.portals\` is folded from),
\`WB_RIDE_PROGRESS\` (own position while a transport carries you, ≤1/s) and
\`WB_TRANSPORT_PROGRESS\` (\`{ guid, entry, pos, docked, progressMs, periodMs }\`
for each transport within view range of you or carrying you, each ≤1/s, with
one last \`inRange: false\` report as it leaves the range — the same facts as
the \`docked\` column of \`state.units()\`).

${table(EVENT_ROWS)}

## Errors & exported values

- \`WrathTransportError\` — the request never got a readable answer (thrown).
- \`WrathRequestError\` — the module answered \`{ ok: false }\` (thrown); carries
  \`code\`, \`status\`, and \`kind: "request" | "game"\`.
- \`EventTimeoutError\` — no event arrived within the timeout (thrown).
- \`EventAbortedError\` — the wait was cancelled by an \`AbortSignal\` before
  anything arrived (thrown; \`reason\` is what the signal was aborted with).
  Every wait honors the client's default signal (\`ConnectOptions.signal\`, a
  signal or a provider consulted per wait); in the runner sandbox that is the
  current snippet's ambient \`signal\`, aborted when the snippet is abandoned
  on timeout. A \`moveTo\` aborted mid-walk also issues \`stop\` before rethrowing.
- \`KNOWN_ERROR_CODES\`: ${errorCodes}.
- \`TRAINER_SPELL_STATE\`: ${trainerStates}.
`;
}

function main(): void {
  checkDrift("WrathClient", WrathClient.prototype, [...CLIENT_ENDPOINTS, ...CLIENT_HELPERS, ...CLIENT_RAW], CLIENT_PLUMBING);
  checkDrift("StateCache", StateCache.prototype, STATE_ROWS, STATE_INTERNAL);
  checkDrift("EventStream", EventStream.prototype, EVENT_ROWS, EVENT_INTERNAL);
  // Touch the error exports so a rename of any breaks the build here too.
  void WrathTransportError;
  void WrathRequestError;
  void EventTimeoutError;
  void EventAbortedError;

  const out = join(import.meta.dir, "API.md");
  Bun.write(out, render());
  console.error(`wrote ${out}`);
}

main();

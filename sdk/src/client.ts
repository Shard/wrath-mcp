/**
 * The typed client over mod-wrathbench.
 *
 * One method per PROTOCOL.md request, exact shapes, no cleverness. This is the
 * surface the model programs against, so it is deliberately boring.
 *
 * ### The two error channels
 *
 * PROTOCOL.md separates transport/request errors (HTTP non-2xx) from game-level
 * errors (events on the WebSocket). The split is not quite "HTTP vs WS",
 * because `POST /session` is synchronous and therefore reports *game* outcomes
 * — `char_create_failed_code_<N>`, `login_failed`, `timeout` — as HTTP status
 * codes too. So:
 *
 *   - `WrathTransportError`  — the request never got an answer (socket refused,
 *     non-JSON body, abort). Always thrown.
 *   - `WrathRequestError`    — the module answered `{ ok: false }`. Always
 *     thrown, and carries `kind: "request" | "game"` so a caller can tell
 *     `token_in_use` (fix your call) from `char_create_failed_code_47` (the
 *     game said no). The game-level ones are *also* on the event stream.
 *
 * Anything the server decides after an action is acked never appears here at
 * all: it arrives as an event, because that is how a client would learn of it.
 */

import {
  actionResponseSchema,
  characterDeleteResponseSchema,
  encodeRawPayload,
  rawOpcodeSchema,
  rawPayloadSchema,
  deleteSessionResponseSchema,
  errorBodySchema,
  faceResponseSchema,
  formatGuid,
  guidKey,
  healthResponseSchema,
  isDecodeError,
  isEvent,
  moveToResponseSchema,
  sessionResponseSchema,
  type ActionRequest,
  type ActionResponse,
  type ActivateTaxiReplyData,
  type BindPointUpdateData,
  type AreaTriggerMessageData,
  type QuestGiverQuestInvalidData,
  type CharacterDeleteResponse,
  type CorpseQueryData,
  type CreateSessionRequest,
  type DeathReleaseLocData,
  type DeleteSessionResponse,
  type ErrorBody,
  type FaceResponse,
  type GossipMessageData,
  type GroupListData,
  type HealthResponse,
  type MailListResultData,
  type PartyCommandResultData,
  type SellItemData,
  type SendMailResultData,
  type BattlefieldStatusData,
  type GroupJoinedBattlegroundData,
  type AuctionCommandResultData,
  type AuctionHelloData,
  type AuctionListData,
  type ShowFrameData,
  type SpellFailureData,
  type SpellGoData,
  type SpellNonMeleeDamageLogData,
  type AttackerStateUpdateData,
  type SpellStartData,
  type InventoryChangeFailureData,
  type LearnedSpellData,
  type CastFailedData,
  type ItemPushResultData,
  type KnownMoveStatus,
  type LootItemData,
  type LootResponseData,
  type LootErrorName,
  type LootWindowData,
  isLootError,
  lootErrorName,
  type LootRollData,
  type ReadItemData,
  type PageTextQueryResponseData,
  type ItemTextQueryResponseData,
  type MoveProgressData,
  type MoveResultData,
  type NameQueryResponseData,
  type AchievementEarnedData,
  type MoveUpdateData,
  type MoveStatus,
  type SelfMoveData,
  type MoveToResponse,
  type NewWorldData,
  type TransferAbortedData,
  type QuestGiverQuestCompleteData,
  type QuestGiverQuestListData,
  type QuestGiverQuestDetailsData,
  type QuestGiverRequestItemsData,
  type QuestGiverOfferRewardData,
  type QuestGiverStatusData,
  type QuestGiverStatusMultipleData,
  type QuestPoi,
  type QuestPoiQueryResponseData,
  type RawField,
  type RawPayload,
  type SessionResponse,
  type TalentsInfoData,
  type TalentTreeData,
  type TalentWipeConfirmData,
  type TrainerBuyFailedData,
  type TrainerListData,
  type TrainerSpellData,
  leaseResponseSchema,
  releaseLeaseResponseSchema,
  type LeaseResponse,
  type ReleaseLeaseResponse,
} from "./protocol";
import {
  EventAbortedError,
  EventStream,
  EventTimeoutError,
  type EventStreamOptions,
  moveEtaMs,
  type StreamEvent,
  type WaitForOptions,
  waitForInTurn,
} from "./events";
import { noteRequest, settleOnLaterTurns } from "./turn";
import {
  arenaJoinText,
  auctionDeposit,
  auctionErrorText,
  mailResultText,
  npcRolesOf,
  partyResultText,
  isQuestGiverMarkerInput,
  chatMessageAsShown,
  ACHIEVEMENT_CHAT_TYPES,
  PLAYER_FLAGS_GHOST,
  pointOf,
  questGiverStatusName,
  StateCache,
  canonicalWord,
  caseFoldedVocabulary,
  type ArenaState,
  type AuctionHouseState,
  type AuctionRow,
  type BagSlotItem,
  type BankContents,
  type BindPoint,
  type ChatEntry,
  type GroupState,
  type MailboxState,
  type PetSpellEntry,
  type PendingRoll,
  type RollChoice,
  ROLL_VOTE,
  type CorpseLocation,
  type NearbyObject,
  type Point3,
  type GameObjectTypeName,
  type ItemInfo,
  type QuestGiverStatusName,
  type QuestLogEntry,
  type TalentState,
  type TalentTree,
  type TaxiNodeRef,
  type TaxiWindow,
  type UnitPosition,
  type UnitView,
  type WorldPosition,
  questLogKey,
  toolCategoryName,
  type RequiredSkill,
} from "./state";
import type { z } from "zod";
import { isFuzzy, normaliseName, resolveName, type ResolvedRef, type ResolveTier } from "./resolve";
import { checkModuleProtocol } from "./version";

/**
 * What every guid-taking method accepts: the opaque decimal string the SDK
 * itself hands out. The wire form is the same string.
 */
export type GuidArg = string;

/**
 * Client-side guid validation, thrown before anything reaches the wire.
 *
 * `number` is rejected outright: 3.3.5a guids carry a high part above
 * Number.MAX_SAFE_INTEGER, so a numeric guid has usually already been
 * precision-truncated — a live trajectory showed one silently targeting
 * nothing. `undefined` is rejected with a pointer to where guids come from,
 * because the module's own `missing_guid` reply cannot name the JS call site.
 *
 * A `bigint` is not on the surface any more (nothing SDK-visible produces
 * one), but a model can still conjure one (`123n`) and it names exactly one
 * guid — so it is repaired to the string form rather than rejected, per
 * the deterministic-repair rule.
 *
 * Everything else — objects, arrays, booleans — is rejected too, or the
 * `asserts` clause would be a lie: the commonest live mistake is passing the
 * whole unit (`sdk.setTarget(state.closest(...))`) instead of `.guid`, and
 * letting it reach the wire buys only the module's generic `invalid_guid`,
 * which cannot name the JS call site or the `.guid` fix.
 *
 * An object with no `guid` key at all is not a unit, and the `.guid` fix
 * points the wrong way: it is most often the call's options put where the
 * guid goes (`reclaimCorpse({ timeout })`, where the guid is optional). That
 * shape is answered with what was received and, when the caller passes it,
 * `usage`: the helper's real signature.
 */
function assertGuid(guid: unknown, arg: string, usage?: string): asserts guid is string | bigint {
  if (guid === undefined || guid === null) {
    throw new TypeError(
      `${arg} is ${guid === undefined ? "undefined" : "null"} — pass a guid as its decimal ` +
        `string (guids come from state.nearbyUnits(), state.closest(...), or event data)`,
    );
  }
  if (typeof guid === "number") {
    throw new TypeError(
      `${arg} is a number — guids exceed Number.MAX_SAFE_INTEGER and a number silently loses ` +
        `precision (targeting nothing); pass the decimal string the state cache gave you (unit.guid)`,
    );
  }
  if (typeof guid === "object" && !Array.isArray(guid) && !("guid" in guid)) {
    throw new TypeError(
      `${arg} is an object with no .guid (received ${showTarget(guid)}), not a guid — ` +
        (usage ??
          `pass a guid as its decimal string (guids come from state.nearbyUnits(), state.closest(...), or event data)`),
    );
  }
  if (typeof guid !== "string" && typeof guid !== "bigint") {
    const kind = Array.isArray(guid) ? "an array" : typeof guid === "object" ? "an object" : `a ${typeof guid}`;
    throw new TypeError(
      `${arg} is ${kind}, not a guid — pass the .guid field itself (unit.guid, not the whole ` +
        `unit): the opaque decimal string from state.nearbyUnits(), state.closest(...), or event data`,
    );
  }
}

/** `reclaimCorpse`'s signature, for an options object put in its optional guid's place. */
const RECLAIM_USAGE =
  "the call is reclaimCorpse(guid?, options?), the guid optional and the options second: " +
  "sdk.reclaimCorpse(undefined, { timeout })";
/** `reclaimCorpseAsync` takes no options; the waiting helper does. */
const RECLAIM_ASYNC_USAGE =
  "reclaimCorpseAsync(guid?) takes no options; the call that takes them is " +
  "sdk.reclaimCorpse(undefined, { timeout })";

/**
 * Resolve `activateTaxi`'s destination — a node name, through the shared
 * `resolveName`, or a node id — against a flight master window.
 * Throws with the known nodes listed on no match or more than one; the
 * current node is a legal target here (the server answers 11, same node).
 */
function resolveTaxiNode(window: TaxiWindow, dest: string | number): TaxiNodeRef {
  const list = () =>
    window.known.map((n) => `${n.nodeId}${n.name === undefined ? "" : `:${JSON.stringify(n.name)}`}`).join(", ");
  if (typeof dest === "number") {
    const hit = window.known.find((n) => n.nodeId === dest);
    if (hit !== undefined) return hit;
    throw new Error(
      `activateTaxi(${window.guid}, ${dest}): node ${dest} is not in the window this flight master last showed ` +
        `(only nodes this character has visited are offered). Known: ${list()}`,
    );
  }
  const named = window.known.filter((n) => n.name !== undefined);
  const hit = resolveName(dest, named, (n) => n.name);
  if (hit.kind === "one") return hit.value;
  if (hit.kind === "none") {
    throw new Error(
      `activateTaxi(${window.guid}, ${JSON.stringify(dest)}): no known node in this flight master's window is named ` +
        `that${named.length === 0 ? " (the module served ids only — pass a node id)" : ""}. Known: ${list()}`,
    );
  }
  throw new Error(
    `activateTaxi(${window.guid}, ${JSON.stringify(dest)}): matches ${hit.candidates.length} nodes (${hit.candidates
      .map((n) => JSON.stringify(n.name))
      .join(", ")}); use the exact name or the node id. Known: ${list()}`,
  );
}

function guidArg(guid: GuidArg, arg: string, usage?: string): string {
  assertGuid(guid, arg, usage);
  return typeof guid === "bigint" ? guidKey(guid) : guid;
}

/**
 * What a composed helper accepts for the thing it acts on: the opaque guid
 * string, or a whole unit from `state.units(...)` / `state.closest(...)`.
 * Passing the unit is the common case — the model just found it — so the
 * helpers read `.guid` off it rather than making the model destructure.
 */
export type GuidOrUnit = GuidArg | UnitView;

/**
 * Resolve a helper's target to a guid string. A `UnitView` (or any object) has
 * its `.guid` taken; a missing or unusable one is rejected loudly with a
 * pointer back to where units come from. A non-object falls through
 * to `guidArg`, so a bare guid string keeps its exact existing validation. A
 * name is handled a step earlier, by `targetRef`.
 */
function guidOf(target: GuidOrUnit, arg: string): string {
  if (target !== null && typeof target === "object") {
    const guid = (target as { guid?: unknown }).guid;
    if (typeof guid === "string" && guid.length > 0) return guidArg(guid, arg);
    throw new TypeError(
      `${arg} got an object with no usable .guid (received ${showTarget(target)}) — pass a unit from ` +
        `state.units(...) or state.closest(...) (each carries a .guid), or the guid string itself`,
    );
  }
  return guidArg(target, arg);
}

/** A guid as the module writes them: decimal digits and nothing else. */
const GUID_TEXT = /^\d+$/;

/** What a name resolved to: the thing's guid, the name it actually landed on, and which tier answered. */
interface NameHit {
  guid: string;
  name: string;
  tier: ResolveTier;
}

/**
 * A helper's target once resolved: the guid it will act on, plus — only when a
 * name matched non-exactly — the `resolved` the result carries back, so the
 * model can see what it acted on rather than being told in a hint.
 */
interface TargetRef {
  guid: string;
  resolved?: ResolvedRef;
}

/** Any helper result, plus the `resolved` a non-exact name match adds to it. */
export type WithResolved<T> = T & { resolved?: ResolvedRef };

/** Fold a ref's `resolved` into a result object, leaving an exact match untouched. */
function withResolved<T extends object>(ref: { resolved?: ResolvedRef }, out: T): WithResolved<T> {
  return ref.resolved === undefined ? out : { ...out, resolved: ref.resolved };
}

/** How many rows a "what was found instead" list quotes before it truncates. */
const SHOWN_MATCHES = 8;

function listNames(rows: readonly { guid: string; name?: string | undefined }[]): string {
  const shown = rows.slice(0, SHOWN_MATCHES).map((r) => `${r.guid}:${JSON.stringify(r.name ?? "?")}`);
  return shown.join(", ") + (rows.length > shown.length ? `, +${rows.length - shown.length} more` : "");
}

/**
 * Resolve a helper target given as a name rather than a guid — what a client
 * picks by looking at it. The tiers and the fuzz budget are the shared
 * `resolveName` (sdk/src/resolve.ts). Two matches is two readings, so it
 * refuses and lists them rather than picking (METHODOLOGY, "Softening"): the
 * SDK never chooses a referent for the model.
 */
function resolveNamedTarget(state: StateCache, name: string, arg: string): NameHit {
  const rows = state.units();
  if (name.trim().length === 0) {
    throw new TypeError(
      `${arg} is an empty string — pass a guid, a unit from state.units(...) / state.closest(...), or the ` +
        `name of something in view`,
    );
  }
  const named = rows.filter((u) => u.name !== undefined);
  const hit = resolveName(name, named, (u) => u.name);
  if (hit.kind === "one") return { guid: hit.value.guid, name: hit.name, tier: hit.tier };
  if (hit.kind === "none") {
    throw new TypeError(
      `${arg} got ${JSON.stringify(name)}, which is neither a decimal guid nor the name of anything in view. ` +
        `In view: [${listNames(named)}] — pass a unit from state.units({ name: ... }) or its .guid`,
    );
  }
  throw new TypeError(
    `${arg} got ${JSON.stringify(name)}, which matches ${hit.candidates.length} things in view ` +
      `([${listNames(hit.candidates)}]); pass the one you mean from state.units({ name: ... }) — the SDK does ` +
      `not choose between referents`,
  );
}

/** The fields of a bag or bank row that item resolution reads. */
interface ItemSlotRow {
  readonly bag: number;
  readonly slot: number;
  readonly itemId?: number | undefined;
  readonly name?: string | undefined;
  readonly stats?: readonly unknown[] | undefined;
  readonly enchants?: readonly string[] | undefined;
}

/**
 * Whether two rows are the same item as far as using or wearing it goes: one
 * entry, and nothing the instance rolled or was given (a suffix's name and
 * stats, an enchantment) tells them apart. An unqueried entry is never the same.
 */
function sameItemAs(a: ItemSlotRow, b: ItemSlotRow): boolean {
  return (
    a.itemId !== undefined &&
    a.itemId === b.itemId &&
    a.name === b.name &&
    JSON.stringify(a.stats ?? []) === JSON.stringify(b.stats ?? []) &&
    JSON.stringify(a.enchants ?? []) === JSON.stringify(b.enchants ?? [])
  );
}

/**
 * Resolve which item an item-taking call means: the `bag`/`slot` pair
 * `state.bag()` / `state.bank()` list, or the item's name in place of `bag`
 * (through the shared `resolveName`). A name that matches
 * nothing or more than one thing is refused with what was found; a `bag`
 * number with no `slot` is refused the same way. The numeric pair is passed
 * through untouched, including one nothing has been observed at — the caller
 * that cares reports that itself.
 *
 * `sameItem: "first"` (useItem, equipItem) treats a name whose matches are all
 * one item — the same entry, name, stats and enchantments, as several stacks
 * of a potion are — as one referent, and acts on the first in `state.bag()`
 * order (backpack, then worn bags by slot), where a client's `/use` by name
 * finds it. Which of identical stacks is used or worn changes nothing
 * (operator, 2026-12-02). The calls where the choice of stack is the point —
 * how many are destroyed, mailed or moved, which letter is read — keep the
 * default `"refuse"`.
 */
function resolveItemSlot(
  items: readonly ItemSlotRow[],
  bagOrName: number | string,
  slot: number | undefined,
  method: string,
  where: string,
  sameItem: "first" | "refuse" = "refuse",
): { bag: number; slot: number; resolved?: ResolvedRef } | { refusal: string } {
  if (typeof bagOrName === "number") {
    if (typeof slot !== "number" || !Number.isInteger(slot)) {
      return { refusal: `${method}: a numeric bag needs its slot too — pass ${method.replace(/\(.*$/, "")}(bag, slot) as ${where} lists them, or the item's name` };
    }
    return { bag: bagOrName, slot };
  }
  const named = items.filter((i) => i.name !== undefined);
  const hit = resolveName(bagOrName, named, (i) => i.name);
  const show = (rows: readonly { bag: number; slot: number; name?: string | undefined }[]) =>
    rows.slice(0, SHOWN_MATCHES).map((i) => `${JSON.stringify(i.name ?? "?")} at bag ${i.bag} slot ${i.slot}`).join(", ") +
    (rows.length > SHOWN_MATCHES ? `, +${rows.length - SHOWN_MATCHES} more` : "");
  if (hit.kind === "one") {
    return {
      bag: hit.value.bag,
      slot: hit.value.slot,
      ...(isFuzzy(hit.tier) ? { resolved: { input: bagOrName, name: hit.name } } : {}),
    };
  }
  if (hit.kind === "none") {
    return { refusal: `${method}: nothing in ${where} is named ${JSON.stringify(bagOrName)} — it holds [${show(named)}]` };
  }
  const first = hit.candidates[0]!;
  if (sameItem === "first" && hit.candidates.every((i) => sameItemAs(first, i))) {
    const name = first.name!;
    return {
      bag: first.bag,
      slot: first.slot,
      ...(normaliseName(name) === normaliseName(bagOrName) ? {} : { resolved: { input: bagOrName, name } }),
    };
  }
  return {
    refusal: `${method}: ${JSON.stringify(bagOrName)} matches ${hit.candidates.length} items in ${where} ([${show(hit.candidates)}]) — pass the bag and slot of the one you mean`,
  };
}

/** `INVENTORY_SLOT_BAG_0`: the bag id the item actions take for the backpack and the worn slots. */
const PLAYER_BAG = 255;
/** `EQUIPMENT_SLOT_END`: worn slots are 0-18 (main hand 15, off hand 16). */
const EQUIPMENT_SLOTS = 19;

/** A cast's item and ground targets, resolved (`CastTargetOptions`). */
interface CastAim {
  targetItem?: { readonly guid: string; readonly label: string };
  targetPoint?: MovePoint;
  resolved?: ResolvedRef;
}

/**
 * A `targetPoint` that names no point, answered as a value with nothing sent:
 * the SDK declining to act, as `moveTo` answers a target it cannot place.
 */
export interface CastPointRefusal {
  readonly ok: false;
  readonly status: "unknown_target";
  readonly hint: string;
  readonly action?: undefined;
  readonly questOffer?: undefined;
}

/** The wire fields a resolved aim adds to `cast_spell` / `use_item`: none when it has neither target. */
function aimFields(aim: CastAim): { itemTargetGuid?: string; destX?: number; destY?: number; destZ?: number } {
  return {
    ...(aim.targetItem === undefined ? {} : { itemTargetGuid: aim.targetItem.guid }),
    ...(aim.targetPoint === undefined ? {} : { destX: aim.targetPoint.x, destY: aim.targetPoint.y, destZ: aim.targetPoint.z }),
  };
}

/**
 * `sellItem`'s refusal of an item given by name: its second argument is the
 * item's own guid. The bag rows of that name are listed with their guids, so
 * the next call can pass one.
 */
function sellItemNameHint(state: StateCache, given: string): string {
  const want = given.trim().toLowerCase();
  const rows = state.bag().items.filter((i) => i.name !== undefined && i.name.toLowerCase() === want);
  const head =
    `sellItem(vendor, itemGuid): ${JSON.stringify(given)} is not an item guid. sellItem takes the item's own guid, ` +
    `the .guid of its row in state.bag().items`;
  if (rows.length === 0) return `${head}; no row there is named that`;
  const shown = rows.slice(0, SHOWN_MATCHES).map((i) => `guid ${i.guid} (bag ${i.bag} slot ${i.slot})`).join(", ");
  return `${head}; ${JSON.stringify(rows[0]!.name)} is there as ${shown}${rows.length > SHOWN_MATCHES ? `, +${rows.length - SHOWN_MATCHES} more` : ""}`;
}

/**
 * Resolve a cast's item target to the guid the target block carries. The
 * candidates are what the character wears (`state.inventory` slots 0-18,
 * addressed as bag 255) and carries (`state.bag()`); the server looks the
 * guid up among the caster's own items, so anything else is refused here.
 * A name goes through the shared `resolveName` and refuses on none or two.
 */
function resolveItemTarget(state: StateCache, ref: ItemTargetRef, arg: string): { guid: string; label: string; resolved?: ResolvedRef } {
  const held = [
    ...state.inventory
      .filter((i) => i.slot < EQUIPMENT_SLOTS)
      .map((i) => ({ bag: PLAYER_BAG, slot: i.slot, guid: i.guid, name: i.name, itemId: i.itemId })),
    ...state.bag().items,
  ];
  const labelOf = (i: { name?: string | undefined; itemId?: number | undefined; guid: string }) =>
    JSON.stringify(i.name ?? (i.itemId === undefined ? `item ${i.guid}` : `item ${i.itemId}`));
  const show = (rows: readonly { bag: number; slot: number; name?: string | undefined }[]) =>
    rows.slice(0, SHOWN_MATCHES).map((i) => `${JSON.stringify(i.name ?? "?")} at bag ${i.bag} slot ${i.slot}`).join(", ") +
    (rows.length > SHOWN_MATCHES ? `, +${rows.length - SHOWN_MATCHES} more` : "");
  const where = "what you wear (state.inventory slots 0-18, bag 255) or carry (state.bag())";
  if (typeof ref === "string" && !GUID_TEXT.test(ref.trim())) {
    const named = held.filter((i) => i.name !== undefined);
    const hit = resolveName(ref, named, (i) => i.name);
    if (hit.kind === "one") {
      const out = { guid: hit.value.guid, label: labelOf(hit.value) };
      return isFuzzy(hit.tier) ? { ...out, resolved: { input: ref, name: hit.name, guid: hit.value.guid } } : out;
    }
    if (hit.kind === "none") throw new TypeError(`${arg}: nothing in ${where} is named ${JSON.stringify(ref)} — you hold [${show(named)}]`);
    throw new TypeError(
      `${arg}: ${JSON.stringify(ref)} matches ${hit.candidates.length} items ([${show(hit.candidates)}]) — pass { bag, slot } of the one you mean`,
    );
  }
  if (ref !== null && typeof ref === "object" && "bag" in ref && typeof ref.bag === "number" && typeof ref.slot === "number") {
    const at = held.find((i) => i.bag === ref.bag && i.slot === ref.slot);
    if (at === undefined) throw new TypeError(`${arg}: nothing is observed at bag ${ref.bag} slot ${ref.slot} in ${where}`);
    return { guid: at.guid, label: labelOf(at) };
  }
  const guid = typeof ref === "string" ? ref.trim() : ref !== null && typeof ref === "object" && "guid" in ref ? ref.guid : undefined;
  if (typeof guid !== "string" || !GUID_TEXT.test(guid)) {
    throw new TypeError(`${arg} takes an item's name, its guid, or { bag, slot } from ${where}`);
  }
  const own = held.find((i) => i.guid === guidKey(guid));
  if (own === undefined) throw new TypeError(`${arg}: guid ${guid} is not an item in ${where}`);
  return { guid: own.guid, label: labelOf(own) };
}

/** `INVENTORY_SLOT_ITEM_END`: equipment, worn bags and the backpack, the slots a repair reaches; the bank's are past it. */
const REPAIRED_SLOTS_END = 39;

/** A `repairAll` second argument that is its options, not an item: a plain object of option keys alone. */
function isRepairOptions(v: unknown): v is RepairOptions {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every((k) => k === "timeout");
}

/**
 * Resolve a cast's ground target to a point: `{ x, y, z }` as given, or a
 * unit (its guid or name) at its position now, as `state.units()` reports
 * it. No axis is made up: a point without z is refused, since the ground
 * height at an arbitrary x, y is nothing a client observes. A referent that
 * yields no point (no z, a name matching none or two, a unit out of view)
 * comes back as `{ unknown }`, as `resolveMoveTarget` does; a malformed point
 * still throws, as `moveTo` does.
 */
function resolveCastPoint(
  state: StateCache,
  ref: GuidOrUnit | { x: number; y: number; z: number },
  arg: string,
): MovePoint | { unknown: string } {
  let target: unknown = ref;
  if (typeof target === "string" && !GUID_TEXT.test(target.trim())) {
    try {
      target = resolveNamedTarget(state, target, arg).guid;
    } catch (e) {
      return { unknown: e instanceof Error ? e.message : String(e) };
    }
  }
  const guid = moveTargetGuid(target);
  if (guid === undefined) {
    if (target !== null && typeof target === "object") {
      const { x, y, z } = target as Record<string, unknown>;
      if (typeof x === "number" && typeof y === "number" && z === undefined) {
        return {
          unknown:
            `${arg} needs z as well as x and y; nothing was sent. The ground height at a point is not something ` +
            `the client observes: take the z of a unit there, or your own (state.self.position)`,
        };
      }
    }
    assertMovePoint(target, arg);
    return { x: target.x, y: target.y, z: target.z };
  }
  const key = guidKey(guid);
  const seen = state.nearby.get(key);
  const at = seen === undefined ? undefined : pointOf(seen)?.value;
  if (at === undefined) {
    return {
      unknown:
        `${arg}: guid ${key} is ${seen === undefined ? "not in view" : "in view but has no observed position yet"}, ` +
        `so there is no point to cast at; nothing was sent. Pass a unit in view or a point { x, y, z }`,
    };
  }
  return { x: at.x, y: at.y, z: at.z };
}

/** A one-line description of a rejected target object, for the error message. */
function showTarget(target: object): string {
  try {
    const json = JSON.stringify(target);
    if (json !== undefined) return json.length > 120 ? `${json.slice(0, 117)}...` : json;
  } catch {
    /* circular or otherwise unserialisable */
  }
  return Array.isArray(target) ? "an array" : "an object";
}

/**
 * Deterministic repair for `moveTo(x, y, z)` written as three
 * positional numbers instead of one `{ x, y, z }`. That shape has exactly one
 * valid reading, and weak models write it across every family (nemotron, hy3,
 * gpt-oss trajectories 2026-08-22). Returns the repaired point, or null when
 * the call is not that shape — every other bad shape still hits the loud
 * assertMovePoint reject. Only the helper `moveTo` repairs the positional form;
 * raw `moveToAsync` stays strict about it (raw actions do not soften).
 * Target *resolution* — point, unit, or guid — is shared by both: it is what the
 * call names, not a rewriting of what it said.
 */
function repairThreeArgMove(
  point: unknown,
  options: unknown,
  rest: unknown[],
): { point: MovePoint; options: MoveToOptions } | null {
  // point=x, options=y, rest[0]=z. A trailing rest[1] object is the real
  // options (moveTo(x, y, z, { timeout })); anything else is ignored.
  if (typeof point === "number" && typeof options === "number" && typeof rest[0] === "number") {
    const trailing = rest[1];
    const opts = trailing !== null && typeof trailing === "object" ? (trailing as MoveToOptions) : {};
    return { point: { x: point, y: options, z: rest[0] }, options: opts };
  }
  return null;
}

/** Client-side position validation for move_to: each axis a finite number. */
function assertMovePoint(point: unknown, method: string): asserts point is MovePoint {
  if (point === null || typeof point !== "object") {
    throw new TypeError(`${method} needs a point object { x, y, z }, got ${point === null ? "null" : typeof point}`);
  }
  for (const axis of ["x", "y", "z"] as const) {
    const v = (point as Record<string, unknown>)[axis];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      const shown = v === undefined ? "undefined" : typeof v === "number" ? String(v) : typeof v;
      throw new TypeError(`${method} position ${axis} must be a finite number, got ${shown}`);
    }
  }
}

/**
 * What a move target resolved to: a point to walk to (with a note when the
 * resolution is worth stating), or nothing walkable at all.
 */
type ResolvedMoveTarget = { point: AimedPoint; guid?: string; note?: string } | { unknown: string };

/**
 * A move's point, with the map the caller's own object named it on when it
 * carried one (a `WorldPosition`: `state.self.position.value`, a corpse, a
 * bind point, another character's position). The map is never sent: a move
 * walks the map the character stands on. It is read only so a refusal does
 * not measure to a point on another map as if it were on this one.
 */
type AimedPoint = MovePoint & { readonly map?: number };

/** The map a caller's object names, when it carries a whole one. */
function mapOf(target: unknown): number | undefined {
  if (target === null || typeof target !== "object") return undefined;
  const map = (target as { map?: unknown }).map;
  return typeof map === "number" && Number.isInteger(map) ? map : undefined;
}

/** `point` with the map `target` names, when it names one. */
function aimed(point: MovePoint, target: unknown): AimedPoint {
  const map = mapOf(target);
  return map === undefined ? point : { ...point, map };
}

/** The guid a move target names, or undefined when it is (meant to be) a point. */
function moveTargetGuid(target: unknown): string | bigint | undefined {
  if (typeof target === "string" || typeof target === "bigint") return target;
  if (target !== null && typeof target === "object") {
    const guid = (target as { guid?: unknown }).guid;
    if (typeof guid === "string" && guid.length > 0) return guid;
    if (typeof guid === "bigint") return guid;
  }
  return undefined;
}

/** The finite x/y/z the caller's own object carries, when it carries all three. */
function ownPoint(target: unknown): MovePoint | undefined {
  if (target === null || typeof target !== "object") return undefined;
  const t = target as Record<string, unknown>;
  const { x, y, z } = t;
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") return undefined;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  return { x, y, z };
}

/**
 * Resolve `moveTo`'s target to a point (earned surface: 4 of 7 runs in
 * the 2026-08-23 fan-out threw a raw `TypeError: moveTo position x must be a
 * finite number, got undefined` from `.x` on a lookup that found nothing).
 *
 * A point is untouched — same validation, same messages, same wire call. A unit
 * or guid resolves through the state cache, exactly the position `state.units()`
 * would report; a unit the cache has lost falls back to the coordinates that
 * unit object itself carries *and says so*, because walking to where something
 * was without mentioning it is the silent wrong behaviour the softening policy
 * forbids; and
 * a guid nothing can be found for is a typed answer, not a throw.
 */
function resolveMoveTarget(target: unknown, state: StateCache, method: string): ResolvedMoveTarget {
  // A name is the third form a client could mean, and moveTo answers a target
  // it cannot resolve with a value rather than a throw — so a name that names
  // nothing, or two things, comes back as `unknown_target` with what was found.
  if (typeof target === "string" && !GUID_TEXT.test(target.trim())) {
    try {
      target = resolveNamedTarget(state, target, `${method}(target)`).guid;
    } catch (e) {
      return { unknown: e instanceof Error ? e.message : String(e) };
    }
  }
  const guid = moveTargetGuid(target);
  if (guid === undefined) {
    // Not a guid-shaped argument: the point path, byte-identical to before —
    // including the message a bare number or a two-axis object earns.
    assertMovePoint(target, method);
    return { point: aimed({ x: target.x, y: target.y, z: target.z }, target) };
  }
  let key: string;
  try {
    key = guidKey(guid);
  } catch {
    throw new TypeError(
      `${method} got ${JSON.stringify(String(guid))}, which is neither a point nor a decimal guid string — ` +
        `pass a point { x, y, z }, a unit from state.units(...) / state.closest(...), or that unit's .guid`,
    );
  }
  // The guid rides along as a planning hint: a unit's z is the z its own
  // movement packets carried, and for a patrolling or sloped NPC that can sit
  // outside the mesh's poly-search box while the ground under it is walkable.
  // With `guid` the module resolves z to the ground at x,y first (PROTOCOL.md
  // move_to); the request still walks to x,y, never to wherever the guid is.
  // Where the unit is now (along its spline, if it is moving), not where the
  // spline ends: a mob chasing us has us as its destination.
  const obj = state.nearby.get(key);
  const seen = obj === undefined ? undefined : pointOf(obj)?.value;
  if (seen !== undefined) return { point: { x: seen.x, y: seen.y, z: seen.z }, guid: key };
  const own = ownPoint(target);
  if (own !== undefined) {
    return {
      point: aimed(own, target),
      guid: key,
      note:
        `guid ${key} is not in view any more, so this walked to (${fmtXY(own)}) — where the object you ` +
        `passed last saw it, not a live position. Re-read state.units(...) on arrival.`,
    };
  }
  const where = obj === undefined ? "not in view" : "in view but has no observed position yet";
  return {
    unknown:
      `${method}: guid ${key} is ${where}, so there is no position to walk to (undefined means unobserved, ` +
      `never zero). ` +
      (obj === undefined
        ? `Re-read a current unit with state.units(...) / state.closest(...) — guids go stale when a unit ` +
          `leaves view — or pass a point { x, y, z }.`
        : `Read it again from state.units(...) in a moment, or pass a point { x, y, z }.`),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Ground distance. Melee range is a horizontal question — a target one step up
 * a slope is in reach — and it is the only distance the helpers ask about.
 */
function distance2d(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Straight-line distance with height. The corpse reclaim range is the one the
 * core measures this way (`corpse->IsWithinDist(player, 39, true)`): a ghost
 * on a cliff over its corpse is out of range however close it looks on a map.
 */
function distance3d(a: Point3, b: Point3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/**
 * A `POST /action` body with the token left out; the client fills it in. The
 * conditional distributes over the union so each member keeps its own fields.
 */
type ActionBody = ActionRequest extends infer T
  ? T extends { token: string }
    ? Omit<T, "token">
    : never
  : never;

/**
 * Error codes PROTOCOL.md documents today, as a runtime list so tests can pin
 * the hint table against it (every code here renders a hint). Widened with
 * `(string & {})` in `ErrorCode` on purpose: a module that adds a code must
 * not break the SDK's parsing, only lose the autocompletion for that one code.
 *
 * Deliberately absent: the per-parameter `missing_*` family beyond the three
 * listed (the module's reply echoes `action` and `param`, which is the hint),
 * the parametric `char_create_failed_code_<N>` / `char_delete_failed_code_<N>`
 * (hinted via `CHAR_RESPONSE_HINTS`), and the dispatch-level `not_found` /
 * `internal` (not reachable through the typed client methods).
 */
export const KNOWN_ERROR_CODES = [
  // authentication (PROTOCOL.md, "Authentication")
  "unauthorized",
  "operator_only",
  "token_mismatch",
  "account_not_leased",
  "character_bound",
  "missing_token",
  "missing_character",
  "token_in_use",
  "unknown_account",
  "account_not_permitted",
  // the GM opt-in (PROTOCOL.md, "POST /session", `allowGm`)
  "gm_account",
  "chat_command",
  "account_owned_by_other_token",
  "account_in_use",
  "character_not_found",
  "invalid_race_class",
  "socket_setup_failed",
  "login_failed",
  "character_missing_after_create",
  "timeout",
  "unsupported_action",
  "no_session",
  "not_in_world",
  "no_player",
  "session_gone",
  // movement extension
  "missing_position",
  "missing_face_target",
  "moving",
  "stunned",
  "no_control",
  "falling",
  // guid-taking actions
  "missing_guid",
  "invalid_guid",
  // raw passthrough
  "opcode_not_allowed",
  "invalid_payload",
  "payload_too_large",
  // a lock the client honours (interact, cast_spell)
  "locked",
] as const;

export type KnownErrorCode = (typeof KNOWN_ERROR_CODES)[number];

export type ErrorCode = KnownErrorCode | (string & {});

/** Error codes that report a decision the game server made, not a bad request. */
const GAME_LEVEL_CODES = new Set<string>([
  "login_failed",
  "character_missing_after_create",
  "timeout",
]);

/** The request never completed: no answer, or an answer we could not read. */
export class WrathTransportError extends Error {
  override readonly name = "WrathTransportError";
  constructor(
    message: string,
    readonly detail?: { method: string; path: string; cause?: unknown },
  ) {
    super(message);
  }
}

/** The module answered, and said no. */
/**
 * What a real client's UI displays for SMSG_CHAR_CREATE result codes
 * (ResponseCodes in the core; only the ones a WrathBench run can plausibly
 * hit). Keyed by decimal code as it appears in `char_create_failed_code_<N>`.
 */
const CHAR_RESPONSE_HINTS: Record<number, string> = {
  // CHAR_CREATE_ERROR is the core's answer when `Player::Create` fails, and
  // what fails it for a create this stack sends is a race and class with no
  // starting data: a pair the game does not allow (a Human Hunter read a
  // bare "character creation error").
  0x30:
    "character creation error: the server answers this for a race/class combination the game does not allow " +
    "(a Human cannot be a Hunter in 3.3.5a) — choose a race and class that go together",
  0x31: "character creation failed",
  // The name is the model's own choice, so this one code is not a
  // dead end but a retry: say what to do about it, in the game's own rules.
  0x32:
    "that name is already in use — choose a different character name and call createSession again " +
    "(2-12 letters, no spaces, no three identical letters in a row; be creative, it is yours for the episode)",
  0x33: "character creation disabled",
  0x35: "the account has reached its character limit on this realm",
  0x36: "the account has reached its character limit",
  0x3a: "class requires an expansion the account lacks",
  0x3e: "that race/class combination is not allowed",
  // The name is the caller's own, so every naming refusal is a
  // retry: it says what the server objected to AND that another name is the
  // way out. Unreachable while the harness assigned the name; not any more.
  0x59: "no name given — choose a character name (2-12 letters, no spaces) and pass it to createSession",
  0x5a: "name too short — choose a longer name (2-12 letters) and call createSession again",
  0x5b: "name too long — choose a shorter name (2-12 letters) and call createSession again",
  0x5c: "name contains an invalid character — letters only, no spaces, digits or punctuation; choose another and call createSession again",
  0x5d: "name mixes languages (letters only, one language) — choose another and call createSession again",
  0x5e: "name is profane — choose another and call createSession again",
  0x5f: "name is reserved — choose another and call createSession again",
};

/**
 * What `face` takes, said once for both of its refusals: the local one for a
 * guid or name, and the module's `missing_face_target`.
 */
const FACE_TAKES =
  "face takes an orientation in radians or an { x, y } point, not a guid or a name — " +
  "to face a unit, pass its position: sdk.face({ x: unit.x, y: unit.y }) with the unit from state.units().";

/**
 * One actionable sentence per request-error code, rendered into the
 * `WrathRequestError` message. Deterministic and model-agnostic: the same
 * pattern as `CHAR_RESPONSE_HINTS`, extended to the codes live runs actually
 * hit. Keys are module error codes (KnownErrorCode plus codes the module
 * added later); an unknown code simply renders without a hint.
 */
const ERROR_CODE_HINTS: Record<string, string> = {
  account_in_use:
    "you already have a live session on this account — sdk already works; do not call createSession again",
  no_session: "call await connect() then await sdk.createSession({...}) first",
  not_in_world:
    "the character is not in the world — if a createSession is still resolving, let it finish; " +
    "if the session is stuck, await sdk.deleteSession() first, then await sdk.createSession({...})",
  token_in_use:
    "another session already holds this token — reuse the existing session; if it is defunct " +
    "(no_player/session_gone), await sdk.deleteSession() to release the token, then await sdk.createSession({...})",
  no_player:
    "the session exists but its player is gone — await sdk.deleteSession() to release the token, " +
    "then await sdk.createSession({...}); a bare createSession is refused with token_in_use while the old record remains",
  // A kick (the core's flood protection among others) closes the socket and
  // tells a client nothing, and the module emits no event for it: why the
  // session ended is not knowable here, so the hint does not guess.
  session_gone:
    "the server ended the session (a client is not told why), and its record can still hold the token — " +
    "await sdk.deleteSession() (ignore its error), then await sdk.createSession({...})",
  unsupported_action:
    "that action is not in the module's whitelist — inspect the sdk surface for what is supported",
  // Only face sends it: a walk runs forward, and a running character faces
  // the way it runs, so a turn mid-walk would steer it off its path.
  moving:
    "a move is running, and a running character faces the way it runs: a turn would steer it off its path, so nothing was sent; " +
    "await sdk.stop() and then face, or walk toward what you want to face",
  // Only face sends it: a stunned client cannot turn (a rooted one can).
  stunned: "you are stunned (state.self.stunned) and cannot turn until it wears off; nothing was sent",
  no_control: "the server has taken control of your character (a fear, a confusion, or the end of your arena match) and you cannot turn until it gives it back (state.self.control); nothing was sent",
  // Only face sends it: a body in the air turns nothing until it lands.
  falling: "you are in the air (falling) and cannot turn until you land; nothing was sent",
  missing_guid:
    "this action needs a guid argument — get one from state.nearbyUnits() or state.closest(...)",
  missing_position: "move_to needs finite x, y and z numbers",
  missing_face_target: FACE_TAKES,
  missing_token: "the request body is missing its session token — call through the sdk client methods",
  missing_character: "createSession needs a character name",
  unknown_account:
    "no account with that name exists in the server's auth database — it passed the allowlist, " +
    "so check the account name itself (or that the account was created on this realm)",
  account_not_permitted:
    "the account name is not on the module's WrathBench.Accounts allowlist for this realm — use a permitted account",
  gm_account:
    "the account holds a security level above player, and without the GM opt-in the module serves player accounts only — " +
    "use an account made with `account create` that no one has raised to GM, or opt in: the MCP server's --allow-gm " +
    "(WRATHBENCH_ALLOW_GM=1), or connect({ allowGm: true }) in the SDK",
  chat_command:
    "the server would run that text as a command (it starts with '.' or '!'), and this session has no GM opt-in, so nothing was sent — " +
    "to say it as chat, drop the leading character; commands are allowed only on a session the operator opted in " +
    "(the MCP server's --allow-gm or WRATHBENCH_ALLOW_GM=1, or connect({ allowGm: true }) in the SDK)",
  account_owned_by_other_token:
    "another live session's token holds a character on this account — wait for that session to end, or use a different account",
  character_not_found: "no character with that name exists on this account — check the name and the account",
  invalid_race_class:
    "that race/class pair is not a legal 3.3.5a combination — pass numeric ids that go together (e.g. race 1 Human, class 1 Warrior)",
  socket_setup_failed: "the module could not open the internal client socket — retry once, then check the server",
  login_failed: "the server refused the login — check the character name and account",
  character_missing_after_create: "the character did not appear after creation — retry createSession once",
  timeout: "the module's internal wait ran out — the world may be busy; retry once before assuming failure",
  invalid_guid:
    "the guid did not parse as a decimal u64 string — pass the .guid exactly as the state cache gave it " +
    "(a unit's from state.units(), an item's from state.bag()), never a name or a rounded number",
  weak_token:
    "the session token is shorter than 32 characters — the module refuses guessable tokens; " +
    "the runner issues a random one per run, so this means a hand-passed token needs replacing",
  unauthorized:
    "the request carried no valid credential — the client must be constructed with the `secret` the " +
    "runner obtained for this token (or, for operator tooling, the port secret from WRATHBENCH_MODULE_SECRET)",
  operator_only:
    "this route (lease, list or delete characters) is for operator tooling holding the port secret; " +
    "a session works only with its own character through createSession/deleteSession",
  token_mismatch:
    "this session's credential is bound to one token and the request named another — use the client " +
    "as constructed; there is no other session to reach",
  account_not_leased:
    "the account named is not the one this session was leased for — omit `account`; the run's account is fixed",
  character_bound:
    "this session's token is bound to the character in `bound` (one it already played, or one a create still in " +
    "flight under it named) and cannot create another — call createSession with that name, or deleteSession and continue with it",
  item_not_usable:
    "the module refused use_item for that bag/slot — the item there has no on-use spell, no quest to start and does not open for loot, " +
    "or the slot is empty or shifted (slots move after looting/selling); check state.bag()",
  no_spell_to_target:
    "that item has no on-use spell to aim: it starts a quest or opens for loot, and neither takes a targetItem or targetPoint; " +
    "nothing was sent — use it without them",
  opcode_not_allowed:
    "sdk.raw() sends only the CMSG_* opcodes on the module's raw allowlist, and this one is not on it — " +
    "where an sdk method sends that opcode (castSpell, questAccept, ...) call the method, otherwise it cannot be sent; " +
    "a mount comes off with dismount(); any other aura you can cancel goes with sdk.raw(\"CMSG_CANCEL_AURA\", [{ u32: spellId }])",
  invalid_payload:
    "the raw payload did not reach the module as whole hex bytes — pass a field list like " +
    "[{ u32: id }, { guid: unit.guid }] and let the SDK pack it",
  payload_too_large: "a raw payload is capped at 512 bytes — no client packet on the allowlist needs more",
  // interact, castSpell and lootCorpse say what the lock takes in their own
  // hint (`lockedHint`); this is the bare code's reading anywhere else.
  locked: "that object is locked and a client would not open it this way: it takes its key or lockpicking, or opens to something in the world; nothing was sent",
};

export class WrathRequestError extends Error {
  override readonly name = "WrathRequestError";
  readonly status: number;
  readonly code: ErrorCode;
  /** `"game"` when the code reports a server decision; `"request"` otherwise. */
  readonly kind: "request" | "game";
  /** Parsed out of `char_create_failed_code_<N>`, when that is the code. */
  readonly charCreateResultCode: number | undefined;
  readonly body: ErrorBody;

  constructor(status: number, body: ErrorBody) {
    const match = /^char_create_failed_code_(\d+)$/.exec(body.error);
    // The numeric code is the server's word; the parenthetical is the string a
    // real client's UI shows for it (GlobalStrings) — client-visible knowledge,
    // added because a bare number proved unactionable in live runs.
    const hint = match ? CHAR_RESPONSE_HINTS[Number(match[1])] : ERROR_CODE_HINTS[body.error];
    super(`module rejected request: ${body.error}${hint ? ` (${hint})` : ""} (HTTP ${status})`);
    this.status = status;
    this.code = body.error;
    this.charCreateResultCode = match?.[1] !== undefined ? Number(match[1]) : undefined;
    this.kind = match !== null || GAME_LEVEL_CODES.has(body.error) ? "game" : "request";
    this.body = body;
  }
}

export interface ConnectOptions {
  /** e.g. `http://worldserver:8086`. */
  baseUrl: string;
  /** Opaque session id chosen by the caller; scopes both actions and events. */
  token: string;
  /**
   * The credential sent as `Authorization: Bearer` on every request and on
   * the `/events` upgrade (module/PROTOCOL.md, "Authentication"). For the
   * snippet child this is the lease secret the runner obtained for `token`
   * (`POST /lease`); for operator tooling — smokes, hygiene, the fleet — it
   * is the port secret. The SDK reads no environment: the caller passes it.
   * Undefined sends no header, which the module answers with
   * `401 unauthorized`.
   */
  secret?: string;
  /**
   * The game account this run occupies, bound operator-side exactly like
   * `token`. When set it is authoritative: it
   * fills an omitted `createSession`/`deleteCharacter` account and overrides any
   * account the model typed, so a snippet can never land on — or delete on —
   * the wrong account (the RUNNER6→RUNNER cross-account corruption this closes).
   * Which account a run occupies is fleet infra, not a model decision, so the
   * model is not told it and cannot choose it. Left undefined (standalone /
   * MCP) the prior behavior stands: the caller's account, else the module
   * default.
   */
  account?: string;
  /**
   * The GM opt-in (module/PROTOCOL.md, "POST /session", `allowGm`). Off by
   * default, and then the module refuses a GM account (`gm_account`) and any
   * chat the server would run as a command (`chat_command`), whatever the
   * account. On, both are the account's own business. Bound like `account`:
   * `createSession`, `deleteCharacter` and `lease` send it, and nothing a
   * call passes overrides it. A session-class client (one holding a lease
   * secret) gets the lease's opt-in whatever it sends, so for the snippet
   * child this is set on the operator's `lease`, never on the child.
   */
  allowGm?: boolean;
  /** Defaults to `baseUrl` with an `ws://`/`wss://` scheme. */
  eventsUrl?: string;
  /** Open the event stream during `connect`. Default true; see the note below. */
  subscribeEvents?: boolean;
  /** Per-request timeout. Default 30000 — `POST /session` blocks up to 20s. */
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  events?: Omit<EventStreamOptions, "url" | "token">;
  state?: { chatTail?: number; notificationTail?: number };
  /**
   * Default abort signal for every wait the client performs (`moveTo`,
   * `waitForTransfer`, `killTarget`, `turnInQuest`, … — anything that awaits an
   * event with a deadline). A function is consulted at the start of each wait,
   * which is how the runner threads the *current snippet's* signal in without
   * the snippet passing anything: when a snippet is abandoned, the waits it
   * left behind reject with `EventAbortedError` instead of outliving it. An
   * explicit `signal` on a call still wins. Undefined means no default.
   */
  signal?: AbortSignal | (() => AbortSignal | undefined);
  /**
   * When the caller's current budget runs out, as an epoch-ms instant (or a
   * function consulted per call, the way `signal` is). The runner passes the
   * moment the sandbox will abandon the running snippet; nothing about a wait
   * changes because of it — it is used only to say, in a `moveTo` result's
   * `hint`, that the walk was always longer than the snippet had left
   * (explain, do not cap). Undefined means no budget is known.
   */
  deadline?: number | (() => number | undefined);
  /**
   * Who is calling, as an id the caller assigns, consulted per call the way
   * `signal` is and recorded on each `ActionHint` as `origin`. The runner
   * passes the id of the snippet whose code is running (a routine an earlier
   * snippet launched keeps that snippet's id), so a hint drained under a later
   * snippet can say whose code raised it. Undefined means no origin.
   */
  origin?: () => number | undefined;
}

export interface WaitForChatOptions {
  /** How long to wait, in ms. Default 10000. */
  timeout?: number;
  /** Only consider lines with `seq >= sinceSeq`. */
  sinceSeq?: number;
  /** Match lines already received first. Default true; `false` waits for a new line only. */
  includeBuffered?: boolean;
}

/** A point to walk to. `o` is ignored: `move_to` takes no orientation. */
export interface MovePoint {
  x: number;
  y: number;
  z: number;
}

/**
 * What `moveTo`/`moveToAsync` accept: a world point, or the thing standing at
 * one — a unit from `state.units(...)` / `state.closest(...)`, or its guid.
 * The unit forms resolve to that unit's position in the state cache at call
 * time (earned by the 2026-08-23 fan-out, where 4 of 7 runs threw a
 * raw `TypeError` reading `.x` off a lookup that returned nothing).
 */
export type MoveTarget = MovePoint | GuidOrUnit;

/**
 * Base run speed in yards per second, 3.3.5a. The ETA hints' fallback when the
 * module has not said how long its walk takes (`etaMs`, an older module).
 */
const RUN_SPEED_YPS = 7;

/**
 * `moveTo`'s default wait for its verdict. Sized for the slower of the two
 * paces a walk can go at, so a route that is all water fits as a route that is
 * all ground did under the old 90s: a 250yd cap with a route up to ~2.4× the
 * straight line, at the 4.72yd/s base swim speed (Unit.cpp `baseMoveSpeed`),
 * plus the module's 3s confirmation deadline.
 */
const DEFAULT_MOVE_TIMEOUT_MS = 135_000;

/** How far around a refused target the module looks for walkable mesh to name (PROTOCOL.md, `target_off_mesh`). */
export const TARGET_NEAREST_RADIUS = 20;

export interface MoveToOptions {
  /**
   * How long to wait for the terminal `WB_MOVE_RESULT`, in ms. Default 135000: the
   * single-move cap is ~250yd, which is ~53s at a base swim speed of 4.72yd/s
   * (~36s at the 7yd/s base run speed), plus the module's 3s
   * server-confirmation deadline and slack for a path that is longer than the
   * straight line.
   */
  timeout?: number;
  /**
   * Walk a route that steps off a ledge instead of refusing it. Without it,
   * `moveTo` takes a ledge on its own only when the fall would cost less than
   * `DROP_BLOCK_FRACTION` of current health (a ghost always; nothing under
   * `FALL_MIN_DAMAGE_DIST` yards hurts), and answers `drop` otherwise. With
   * it the ledge is walked whatever the estimate — the fall is then the
   * server's to charge, as it would a client's. It applies to drops only: a
   * step too steep to walk up is refused forced or not, since no client walks
   * up a ledge, and so is a step that would land underground (`drop` with
   * `surfaceZ`).
   */
  force?: boolean;
  /**
   * Fly the leg: a straight line to the point at its z, at flight speed, for
   * a character the server has told it can fly (a flying mount where flying
   * is allowed, a flight form: `state.self.canFly`). Without it the character
   * walks, and a ground refusal stays a refusal, unless it is already in the
   * air after a flight that ended there (`state.self.airborne`), when every
   * move flies. A flight ends on the ground when the point is on it, in the
   * water swimming where its line enters water (the server then takes a
   * flying mount as it does a client's), else in the air, hovering, until a
   * flight lands it. Refused `cannot_fly` for a
   * character that cannot fly; nothing is sent.
   */
  fly?: boolean;
}

/**
 * The outcome of a `move_to`, as the server decided it.
 *
 * A *returned* discriminated union rather than a thrown error, and deliberately
 * so: PROTOCOL.md splits transport/request errors (HTTP non-2xx) from
 * game-level outcomes (events), and `no_path` / `too_far` / `interrupted` are
 * squarely the second kind — the game answering the question that was asked,
 * not the call being wrong. Modelling them as exceptions would put a normal
 * answer ("there is no path there") on the same channel as `not_in_world`, and
 * a snippet that forgot a `try` would abort a run over it. `if (!result.ok)` is
 * hard to forget and hard to get wrong.
 *
 * `position` is the server-confirmed position the character actually ended at,
 * whatever the status — which is exactly what the next decision needs.
 */
export type MoveResult =
  | {
      readonly ok: true;
      readonly status: "arrived";
      readonly moveId: number;
      /**
       * The unit this move drove when it was not the character — the vehicle
       * or possessed unit the client moves (`state.self.control`); `position`
       * is then that unit's. Absent on the character's own walk.
       */
      readonly mover?: string;
      /** The leg was flown (a flying mover's straight line), not walked over the mesh. */
      readonly flight?: boolean;
      /**
       * The character swims where the move left it (its own movement packets
       * carry the swim flag). Absent on another unit's move and after a port.
       */
      readonly swimming?: true;
      readonly position: UnitPosition;
      readonly seq: number;
      readonly ts: number;
      /**
       * The route this walk took, in yards (3D), as the module planned it:
       * present on a verdict of a move that was dispatched and walked.
       */
      readonly pathLength?: number;
      /**
       * Present when the navmesh resolved the request to a ground z more than
       * 1y from the z asked for: the move still arrived (x/y matched), and this
       * is the z it actually walked to. Quote it next time.
       */
      readonly meshZ?: number;
      /**
       * What the result means beyond the status: the z the mesh chose (`meshZ`
       * above), and/or the note that this walk was longer than the caller's
       * remaining snippet budget. Absent when there is nothing to say.
       */
      readonly hint?: string;
      /**
       * Present when the move ended aboard a transport (tram car, boat) that
       * the server is now carrying the character on. `state.self.position`
       * keeps updating from `WB_RIDE_PROGRESS` for the ride.
       */
      readonly onTransport?: { readonly guid: string; readonly entry: number };
    }
  | {
      readonly ok: true;
      readonly status: "transferred";
      readonly moveId: number;
      readonly mover?: string;
      readonly flight?: boolean;
      readonly swimming?: true;
      /** Where the character was on the old map when the portal took it. */
      readonly position: UnitPosition;
      readonly seq: number;
      readonly ts: number;
      /**
       * The route this walk took, in yards (3D), as the module planned it:
       * present on a verdict of a move that was dispatched and walked.
       */
      readonly pathLength?: number;
      /** The map and arrival point `SMSG_NEW_WORLD` announced, server-confirmed. */
      readonly to: WorldPosition;
      readonly hint: string;
    }
  | {
      /**
       * A same-map teleport (Hearthstone, graveyard port) took the character
       * mid-move. No map change: `to` is the arrival point the server's
       * `MSG_MOVE_TELEPORT_ACK` carried, already on `state.self.position`.
       */
      readonly ok: true;
      readonly status: "teleported";
      readonly moveId: number;
      readonly mover?: string;
      readonly flight?: boolean;
      readonly swimming?: true;
      /** Where the character was when the teleport took it. */
      readonly position: UnitPosition;
      readonly seq: number;
      readonly ts: number;
      /**
       * The route this walk took, in yards (3D), as the module planned it:
       * present on a verdict of a move that was dispatched and walked.
       */
      readonly pathLength?: number;
      readonly to: UnitPosition;
      readonly hint: string;
    }
  | {
      /**
       * Nothing was dispatched: the unit or guid handed to `moveTo` names no
       * position the state cache can see, so there is no point to walk to and
       * no move to have an outcome (`unknown_target`), or the character is a
       * corpse, which cannot move (`dead`; a released ghost can). Not a `WB_MOVE_RESULT` status — the module's
       * status vocabulary is the module's word; this arm is the SDK
       * answering before the wire, the way `killTarget` answers `lost`.
       */
      readonly ok: false;
      /** `dead`: our body is dead and not released; a corpse cannot move, a ghost can. */
      readonly status: "unknown_target" | "dead";
      /** Never present here: there was no move. */
      readonly moveId?: undefined;
      readonly position?: undefined;
      readonly seq?: undefined;
      readonly ts?: undefined;
      readonly pathLength?: undefined;
      readonly reachedPos?: undefined;
      readonly door?: undefined;
      readonly dz?: undefined;
      readonly surfaceZ?: undefined;
      readonly nearest?: undefined;
      readonly mover?: undefined;
      readonly flight?: undefined;
      readonly swimming?: undefined;
      readonly swim?: undefined;
      /** Why the target resolved to nothing, and what to pass instead. */
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: Exclude<KnownMoveStatus, "arrived" | "transferred" | "teleported"> | (string & {});
      readonly moveId: number;
      /** The unit this move drove, or was asked to drive, when it was not the character; `position` is then that unit's. */
      readonly mover?: string;
      /** The leg was flown: a flying mover's straight line, judged against the client's own geometry. */
      readonly flight?: boolean;
      /** The character swims where it stands (its own movement packets carry the swim flag), as on an arrival. */
      readonly swimming?: true;
      readonly position: UnitPosition;
      readonly seq: number;
      readonly ts: number;
      /**
       * The route this walk took, in yards (3D), as the module planned it:
       * present on a verdict of a move that was dispatched and walked.
       */
      readonly pathLength?: number;
      /**
       * `path_incomplete`: how far the mesh could get toward the request (the
       * module already tried one subdivision from here); route around, or
       * approach from another side. For a flown leg it is how far the
       * straight line is clear. `drop`: the last point before the route
       * steps off a ledge — the edge, on the level the route reached it on.
       * The point the hint names: read it here, not out of the hint's text.
       */
      readonly reachedPos?: Point3;
      /**
       * `path_incomplete` only, when a door the server holds shut stands
       * across the route: the door, and `reachedPos` is where the walk stops
       * short of it. `interact(door.guid)` uses it as a client's click does.
       */
      readonly door?: MoveDoor;
      /**
       * `target_off_mesh` only: the walkable ground nearest the requested
       * point within 20y that a move from where the character stands can
       * reach, or `null` when none is within that.
       */
      readonly nearest?: Point3 | null;
      /**
       * The signed vertical step the route would have taken at `reachedPos`:
       * on a `drop` a fall (negative), and on a `path_incomplete` a climb
       * (positive) no client walks up, refused whatever `force` says.
       */
      readonly dz?: number;
      /**
       * `drop` only, when the step's foot lies under the ground at its x,y:
       * the surface it is under. Refused forced or not; quote a z on the
       * surface instead.
       */
      readonly surfaceZ?: number;
      /**
       * `path_incomplete` only: a move to or from a point under the water's
       * surface, refused at planning because its straight swim line through
       * open water is clear only as far as `reachedPos`; or a flown line
       * refused in the water, where the flight swims.
       */
      readonly swim?: boolean;
      /** What the status means and what to try next. See `MOVE_HINTS`. */
      readonly hint?: string;
    };

/** A door the server holds shut across a move's route (`MoveResult.door`): the game object and where it stands. */
export interface MoveDoor {
  readonly guid: string;
  readonly entry: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** How far one move reaches, across and (flown) up or down: the module's bound (PROTOCOL.md, `too_far`). */
const MOVE_REACH_YARDS = 250;

/**
 * What one move covers, the `too_far` hint's recovery. The module's 250y is
 * not what a snippet can walk: it is ended at 30s, ~200y at run speed, and an
 * awaited walk past that killed 14+ snippets across every model (operator,
 * 2026-11-18). The limit stays the module's.
 */
const MOVE_REACH_SENTENCE =
  `one move (moveTo or moveToAsync alike) covers ~250y, but an awaited moveTo in a snippet only ~200y, ` +
  `what its 30s allow at run speed. Walk to an intermediate point; walk farther from a routine or with moveToAsync.`;

/**
 * Per-status recovery recipes (what happened, what it means,
 * the next step), in the result rather than in a trajectory nobody reads twice.
 * Before the module split `no_path` into causes one hint
 * covered four failures and qwen (2026-08-22 roster) spent 8 turns discovering
 * which one it had; the cause is now the module's word and the hint is only the
 * recovery that follows from it.
 */
export const MOVE_HINTS: Readonly<Record<string, (point: MovePoint, data: MoveResultData) => string>> = {
  too_far: (p, d) => {
    // The module's reach is 250y across and, on a flown leg (the only one
    // that goes to the z asked for), 250y up or down. A refusal for a point
    // within reach across is the height's, and says so: the distance across
    // would read as a point well inside one move.
    const across = Math.hypot(p.x - d.pos.x, p.y - d.pos.y);
    const dz = p.z - d.pos.z;
    if (across <= MOVE_REACH_YARDS && Math.abs(dz) > MOVE_REACH_YARDS) {
      return (
        `(${fmtXY(p)}, z ${p.z.toFixed(1)}) is ${Math.round(Math.abs(dz))}y ${dz > 0 ? "above" : "below"} where you are; ` +
        `one flown move (moveTo or moveToAsync alike) covers ~250y up or down. Fly to an intermediate height first.`
      );
    }
    return `(${fmtXY(p)}) is ${Math.round(across)}y from where you stand, in a straight line; ${MOVE_REACH_SENTENCE}`;
  },
  no_mesh: (p) =>
    `no navmesh is loaded under you or under (${fmtXY(p)}); this is a harness data limitation, not a route ` +
    `problem. Nothing to retry here — choose a destination in a mapped area.`,
  target_off_mesh: (p, d) => {
    // The module's bounded answer about the agent's own point (operator
    // decision, 2026-10-05): the nearest walkable mesh within 20y, or none.
    // Its distance is said across and up or down, never 2D alone: a road
    // directly over the point asked for is 0y away on the map and 16y up.
    const asked = `(${fmtXY(p)}, z ${p.z.toFixed(1)}) is not on walkable ground`;
    const recover = d.swimming === true ? SWIMMER_RECOVER : "Pick a point on a road or floor, or where an NPC stands.";
    const n = d.nearest;
    if (n === undefined) return `${asked}. ${recover}`;
    if (n === null) return `${asked}, and nothing walkable lies within ${TARGET_NEAREST_RADIUS}y of it. ${recover}`;
    const across = distance2d(p, n);
    const dz = n.z - p.z;
    const vertical = Math.abs(dz) < 1 ? "" : `${Math.round(Math.abs(dz))}y ${dz > 0 ? "above" : "below"} the point asked for`;
    if (across < 1) {
      return (
        `${asked}; walkable ground at this x,y is at z ${n.z.toFixed(1)}${vertical ? `, ${vertical}` : ""}. ` +
        (d.swimming === true ? `Move to that z. ${SWIMMER_RECOVER}` : `Move to that z, or pick a point on a road or floor, or where an NPC stands.`)
      );
    }
    return (
      `${asked}; the nearest walkable ground within ${TARGET_NEAREST_RADIUS}y is (${fmtXY(n)}, z ${n.z.toFixed(1)}), ` +
      `${Math.round(across)}y away${vertical ? ` and ${vertical}` : ""}. ${recover}`
    );
  },
  start_off_mesh: () =>
    `the character's own position is not on the walkable mesh and no walkable ground lies within 10y of it ` +
    `(a transport deck, a ledge, a wedge of terrain the mesh misses), so no destination and no sweep of ` +
    `nearby points can fix it. Step onto ordinary ground if you can; when every moveTo fails the same way, ` +
    `stop(), stand still a few seconds, then useItem() the Hearthstone from state.bag() — it is a spell ` +
    `cast, ignores pathing, and returns you to your bound inn; retry it if the cast fails with ` +
    `SPELL_FAILED_MOVING.`,
  path_incomplete: (p, d) =>
    d.door !== undefined
      ? doorHint(p, d)
      : isClimb(d)
      ? climbHint(d.dz as number, d.reachedPos ?? d.pos)
      : d.swim === true
      ? swimLineHint(p, d)
      : d.flight === true
      ? `the straight flight line to (${fmtXY(p)}, z ${p.z.toFixed(1)}) runs into terrain or a building` +
        (d.reachedPos ? `; it is clear as far as reachedPos (${fmtXY(d.reachedPos)}, z ${d.reachedPos.z.toFixed(1)})` : "") +
        `. Fly higher (a point well above the ground between) or around it, in a leg or two.`
      : `the walkable mesh has no continuous route to (${fmtXY(p)})` +
        (d.reachedPos ? `; it ends at reachedPos (${fmtXY(d.reachedPos)}, z ${d.reachedPos.z.toFixed(1)})${heightGap(d.reachedPos.z - p.z)}` : "") +
        (d.swimming === true
          ? `. ${SWIMMER_ROUTE}`
          : `. The module already tried one subdivision. Route around (a road, a ramp, a door) or approach from ` +
            `another side.`),
  drop: (p, d) => {
    const edge = d.reachedPos ?? d.pos;
    if (d.surfaceZ !== undefined) return buriedFootHint(p, d, d.surfaceZ);
    const n = d.dz === undefined ? "several" : Math.abs(d.dz).toFixed(1);
    return (
      `the route to (${fmtXY(p)}, z ${p.z.toFixed(1)}) steps off a ledge of ${n} yards at (${fmtXY(edge)}); ` +
      `the character stopped at the edge and did not take the drop. Pick a destination on this level, ` +
      `find the ramp/stairs that connect the two, or pass { force: true } to take it anyway.`
    );
  },
  interrupted: () =>
    `the move stopped early (death, root, stun, or the server rejected the movement). Check state.self, ` +
    `then retry from where you are.`,
  // A root (module/PROTOCOL.md, `rooted`): a refusal carries no route, a walk
  // the root stopped does. A stun is the same under its own name (`stunned`).
  rooted: (_p, d) => (d.pathLength === undefined ? ROOTED_MOVE_HINT : ROOTED_WALK_HINT),
  stunned: (_p, d) => (d.pathLength === undefined ? STUNNED_MOVE_HINT : STUNNED_WALK_HINT),
  no_control: (_p, d) => (d.pathLength === undefined ? NO_CONTROL_MOVE_HINT : NO_CONTROL_WALK_HINT),
  // The body is in the air on a fall (module/PROTOCOL.md, `falling`), or a
  // flight was asked of a character that cannot fly (`cannot_fly`).
  falling: () => FALLING_MOVE_HINT,
  cannot_fly: () => CANNOT_FLY_HINT,
  // A knockback threw the character off its walk (`knocked_back`).
  knocked_back: () => KNOCKED_BACK_HINT,
  // The client moves another unit (module/PROTOCOL.md, `controlling`): a
  // refusal carries no route, a walk the handover ended does.
  controlling: (_p, d) => (d.pathLength === undefined ? CONTROLLING_MOVE_HINT : CONTROLLING_WALK_HINT),
  superseded: () => `a newer moveTo replaced this one and is the move walking now.`,
  // The module ends a move `stopped` only for a `stop` action while the move
  // is active (module/PROTOCOL.md, "stop"), and only this run's client sends
  // one: the caller's own `stop()`, the stop `moveTo` sends after a refusal
  // in `MOVE_LEAVES_NO_STOP`, and the stop on a snippet's abandon. No SDK
  // helper stops a walk as part of a flow that succeeds. "after another moveTo
  // was refused" is that second stop: it ends a walk a different caller
  // started. The operator's wording (2026-10-16).
  stopped: () =>
    `stop() ended this move, called from within this run: by your own code, after another moveTo was refused, ` +
    `or at a snippet's time limit.`,
};

/**
 * A swimmer's `path_incomplete` (`MoveResult.swimming`), in place of the
 * land's road, ramp and door: a move swims by itself through the water it
 * meets, so the way on is the shore (operator, 2026-12-08).
 */
const SWIMMER_ROUTE =
  "You are swimming, and moveTo swims through the water it meets: swim to where the shore meets the water and " +
  "walk on from there, or try another stretch of shore.";

/** A swimmer's `target_off_mesh`, in place of the land's road or floor (operator, 2026-12-08). */
const SWIMMER_RECOVER =
  "You are swimming: pick a point in open water, on or under the surface, which moveTo swims to, or one on the shore.";

/** The wire's door as the result carries it: the fields it names, nothing the wire may add. */
function moveDoor(d: NonNullable<MoveResultData["door"]>): MoveDoor {
  return { guid: d.guid, entry: d.entry, x: d.x, y: d.y, z: d.z };
}

/**
 * A swim through open water the module refused at planning (`swim`): the
 * straight line to a point under the surface, or up to the surface over a
 * body under it, runs into something solid or out of the water, and
 * `reachedPos` is how far it is clear. What a swimmer there does: go round
 * in straight legs, with the breath bar in mind. Proposed wording, for the
 * operator's approval.
 */
export function swimLineHint(p: MovePoint, d: MoveResultData): string {
  const r = d.reachedPos;
  return (
    `${SWIM_HINT_HEAD} to (${fmtXY(p)}, z ${p.z.toFixed(1)}) runs into rock, a wall or the bed, or out of the water` +
    (r ? `; it is clear as far as reachedPos (${fmtXY(r)}, z ${r.z.toFixed(1)})` : "") +
    `. Swim round it in straight legs through open water, one moveTo each. Under the surface the breath bar runs ` +
    `(state.self.mirrorTimers).`
  );
}

/** How a swim line's hint begins (`swimLineHint`), so a merged tally line can tell it (`mergeHintText`). */
const SWIM_HINT_HEAD = "the straight swim line";

/** How a shut door's hint begins (`doorHint`), so a merged tally line can tell it (`mergeHintText`). */
const DOOR_HINT_HEAD = "a closed door";

/**
 * A `path_incomplete` at a door the server holds shut (`MoveResult.door`):
 * the door named, by its name when the client has it (`name`, from the
 * state cache), and what a player there does. Not the mesh's hint: the
 * route exists, the door is shut, and neither another route nor unstuck()
 * is the way through. The guid is said once, in the call that uses it.
 * Proposed wording, for the operator's approval.
 */
export function doorHint(p: MovePoint, d: MoveResultData, name?: string, opens?: string): string {
  const door = d.door!;
  // A summoned object (`createdByGuid`: a boss's ice block) is not offered as
  // a door to open: the module refuses a walk at one only when no way round
  // it was found, and opening it is not how a player gets past it. A door of
  // the map keeps the sentence.
  if (door.createdByGuid !== undefined && door.createdByGuid !== "0") opens = "";
  const who = name !== undefined && name !== "" ? `${name} (entry ${door.entry})` : `entry ${door.entry}`;
  const r = d.reachedPos;
  return (
    `${DOOR_HINT_HEAD}, ${who}, at (${fmtXY(door)}, z ${door.z.toFixed(1)}) stands across the route to (${fmtXY(p)})` +
    (r ? `; the walk stops short of it at reachedPos (${fmtXY(r)}, z ${r.z.toFixed(1)})` : "") +
    (opens === "" ? "." : `. ${opens ?? `Open it with interact("${door.guid}"), or find what opens it.`}`)
  );
}

/** The move verdicts that took the character where a move ended it: an arrival, a portal, a teleport. */
const MOVE_SUCCEEDED: ReadonlySet<string> = new Set(["arrived", "transferred", "teleported"]);

/**
 * The two ends of a move the caller's own code makes: a newer move
 * (`superseded`) or a `stop()` (`stopped`). Re-sending a move is how a caller
 * steers, so these are the steering, not a failure, and neither `moveTo` nor
 * `moveToAsync` tallies them for the harness (operator, 2026-10-20 for
 * `moveToAsync`, 2026-11-18 for `moveTo`). The call's own result still says
 * which it was.
 */
const MOVE_STEERED: ReadonlySet<string> = new Set(["superseded", "stopped"]);

/**
 * `moveToAsync` verdicts the harness does not report: the move's own success
 * (an arrival, a portal, a teleport), and the steering (`MOVE_STEERED`).
 */
const ASYNC_MOVE_UNREPORTED: ReadonlySet<string> = new Set([...MOVE_SUCCEEDED, ...MOVE_STEERED]);

/**
 * How long `moveToAsync` waits after an undispatched ack (no `pathLength`)
 * for the refusal that goes with it, in ms. The module emits the refusal in
 * the same call as the ack (the 2026-10-20 party runs: 1 ms apart); this only
 * bounds the socket race, and an older module's ack, which never carries a
 * route, costs no more than this.
 */
const ASYNC_MOVE_VERDICT_MS = 250;

/**
 * What a `path_incomplete` (a climb's among them) ends on: `unstuck()` named, and
 * no more. Its first call sends nothing and says what a second will do. Said
 * once per stretch of those refusals (`moveRecipe`; operator decision,
 * 2026-11-15).
 */
const UNSTUCK_POINTER = 'With no way out, unstuck() is the game\'s "I\'m stuck".';

/**
 * A tally line's hint when a later failure of the same kind replaces an
 * earlier one's: the newer text, still ending on the unstuck() pointer when
 * the earlier one carried it, so the line that holds a stretch's first
 * refusal keeps the sentence the later ones leave off. Wherever lines merge.
 * Never onto a shut door's (`doorHint`) or a refused swim line's
 * (`swimLineHint`): unstuck() is not the way through either.
 */
export function mergeHintText(older: string, newer: string): string {
  return older.includes(UNSTUCK_POINTER) && !newer.includes(UNSTUCK_POINTER) && !newer.startsWith(DOOR_HINT_HEAD)
    && !newer.startsWith(SWIM_HINT_HEAD)
    ? `${newer} ${UNSTUCK_POINTER}`
    : newer;
}

/** `text` without the unstuck() pointer: a remembered refusal replayed is a later one of its stretch. */
function withoutUnstuckPointer(text: string): string {
  return text.replace(` ${UNSTUCK_POINTER}`, "");
}

/** The refusal of a move while dead and not released; nothing is sent. */
const DEAD_MOVE_HINT =
  "you are dead and a corpse cannot move; nothing was sent. sdk.repop() releases your spirit, and a ghost can walk.";

/**
 * `rooted`, refused: the module was told the character is rooted and sent
 * nothing. Proposed wording, for the operator's approval.
 */
const ROOTED_MOVE_HINT =
  "you are rooted and cannot move until it wears off; the move was not sent. You can still turn (face) and cast.";

/**
 * `rooted`, mid-walk: a root stopped a walk where the character stood.
 * Proposed wording, for the operator's approval.
 */
const ROOTED_WALK_HINT = "a root stopped you mid-walk where you stand; you cannot move until it wears off.";

/**
 * `stunned`, refused: the unit the client moves is stunned
 * (`state.self.stunned` for the character), and nothing was sent. Proposed
 * wording, for the operator's approval.
 */
const STUNNED_MOVE_HINT =
  "you are stunned (state.self.stunned) and can neither move nor turn until it wears off; the move was not sent.";

/** `stunned`, mid-walk: a stun stopped a walk where the character stood. Proposed wording. */
const STUNNED_WALK_HINT = "a stun stopped you mid-walk where you stand; you cannot move or turn until it wears off.";

/**
 * `no_control`, refused: the server has withheld the character
 * (`state.self.control`), and nothing was sent. Proposed wording, for the
 * operator's approval.
 */
const NO_CONTROL_MOVE_HINT =
  "the server has taken control of your character (you are feared or confused, or your arena match has ended), so " +
  "you can neither move nor turn until it gives it back (state.self.control); the move was not sent.";

/** `no_control`, mid-walk. Proposed wording. */
const NO_CONTROL_WALK_HINT =
  "the server took control of your character mid-walk (a fear, a confusion, or the end of your arena match); you " +
  "cannot move or turn until it gives it back (state.self.control).";

/** `falling`: the body is falling and steers nothing until it lands. Proposed wording. */
const FALLING_MOVE_HINT =
  "you are in the air (a jump, a knockback, or a fall after losing the ability to fly) and cannot move until you " +
  "land; the move was not sent. Move again once you have landed.";

/** `knocked_back`: a knockback ended the walk. Proposed wording. */
const KNOCKED_BACK_HINT =
  "a knockback threw you off this walk; you come down where it threw you (state.self.position updates on the " +
  "landing). Move again from there once you have landed.";

/** `cannot_fly`: `fly` for a character the server has not said can fly. Proposed wording. */
const CANNOT_FLY_HINT =
  "{ fly: true } needs a character that can fly (on a flying mount where flying is allowed, or in a flight form); " +
  "this one cannot, so nothing was sent. Move without fly to walk.";

/**
 * `controlling`, refused: the server holds a mover for this client (a
 * vehicle, a possessed unit: `state.self.control.mover`) that the walker
 * cannot reach — not in view on this map — so nothing was sent.
 */
const CONTROLLING_MOVE_HINT =
  "the unit you control (state.self.control.mover) is not on your map or not in view, so there is nothing to " +
  "drive; the move was not sent. Wait for control to return (a possession ends on its own or with its recall " +
  "spell on state.pet(); leaveVehicle() leaves a vehicle), then move again.";

/** `controlling`, mid-walk: control changed hands and the walk ended where its unit stood. */
const CONTROLLING_WALK_HINT =
  "control changed hands mid-walk (state.self.control.mover) and the walk ended where its unit stood; " +
  "read state.self.control and move again from here.";

/** `UNIT_NPC_FLAG_SPELLCLICK` (AzerothCore `UnitDefines.h`): the unit takes `CMSG_SPELLCLICK`; cleared while its seats are full. */
const UNIT_NPC_FLAG_SPELLCLICK = 0x0100_0000;

/** `TARGET_FLAG_DEST_LOCATION` (`SpellDefines.h`): the SpellCastTargets mask bit for a ground point. */
const TARGET_FLAG_DEST_LOCATION = 0x40;

/** `interrupted` when the verdict found the character dead. */
const MOVE_DIED_HINT =
  "the move stopped because the character died. A corpse cannot move: sdk.repop() releases the spirit, and a ghost can walk.";

/**
 * A ghost walked into a dungeon portal and the server refused it
 * (`MapMgr::PlayerCannotEnter` sends the bodiless `SMSG_CORPSE_NOT_IN_INSTANCE`
 * when the corpse is not in that dungeon or one inside it). The move that
 * crossed the portal still reads `arrived`. Names the corpse from
 * `state.self.corpse` when the cache has it.
 */
function corpseNotInInstanceHint(state: StateCache): string {
  const corpse = state.self.corpse?.value;
  const where =
    corpse === undefined
      ? "your corpse is not inside it"
      : corpse.instanceMap !== undefined
        ? `your corpse is inside map ${corpse.instanceMap}`
        : `your corpse is on map ${corpse.map} at (${fmtXY(corpse)})`;
  return (
    `the server refused the dungeon portal: a ghost can enter only the dungeon its corpse lies in, and ${where}. ` +
    `Walk to the corpse and reclaimCorpse(), or resurrect at a Spirit Healer (spiritHealerActivate), then enter alive.`
  );
}

/**
 * The server's fall-damage rule (Player::HandleFall in the pinned core): a fall
 * shorter than `FALL_MIN_DAMAGE_DIST` yards is free; past it the damage is
 * `FALL_DMG_EQU_SLOPE * (height - safeFall) + FALL_DMG_EQU_INTERCEPT` of max
 * health, capped at max health, at the world's default fall-damage rate. Safe
 * Fall (a rogue passive and a few buffs) shortens the fall by its yards. The
 * same constants, so the estimate is what the server will charge — barring a
 * Feather Fall / Slow Fall buff (free) or a damage absorb, both rare and both
 * in the character's favour.
 */
export const FALL_MIN_DAMAGE_DIST = 13.48;
const FALL_DMG_EQU_SLOPE = 0.018;
const FALL_DMG_EQU_INTERCEPT = -0.2426;
export function estimateFallDamage(height: number, maxHealth: number, safeFall = 0): number {
  if (!(height >= FALL_MIN_DAMAGE_DIST) || !(maxHealth > 0)) return 0;
  const fraction = FALL_DMG_EQU_SLOPE * (height - safeFall) + FALL_DMG_EQU_INTERCEPT;
  if (fraction <= 0) return 0;
  return Math.min(Math.floor(fraction * maxHealth), maxHealth);
}

/**
 * Where the default drop guard draws its line (operator decision,
 * 2026-10-05): a ledge is taken on its own unless the estimated fall would
 * cost this fraction of *current* health or more — that is, would leave the
 * character at about a fifth of what it has now, or dead. A ghost is always
 * let through: the dead take no fall damage, and a corpse run that the old
 * guard refused (295 refusals in one run, every one a 3–5y step) was the
 * case that moved the line.
 */
export const DROP_BLOCK_FRACTION = 0.8;

/** The SDK's reading of a `drop` the module refused: take it, or not, and why. */
export interface DropJudgement {
  readonly take: boolean;
  /** The step, downward positive; a climb is negative. */
  readonly height: number;
  /** Estimated damage of the fall; 0 for a ghost or a free fall; undefined when health is unobserved. */
  readonly damage?: number;
  readonly health?: { readonly current: number; readonly max: number };
  /** What the judgement means, for the hint. */
  readonly note: string;
}

/**
 * A route refused for a step up (`path_incomplete` with a positive `dz`): no
 * client walks up a ledge, so it is refused whatever the caller asked, and
 * `force` (a `drop`'s) does not apply. The module answered it as a `drop`
 * before; the status now says it is a route the client cannot walk.
 */
function isClimb(d: { status: string; dz?: number }): boolean {
  return d.status === "path_incomplete" && d.dz !== undefined && d.dz > 0;
}

/** The hint of a climb (`isClimb`), and of a `drop` judged as one. */
function climbHint(dz: number, edge: { x: number; y: number }): string {
  return (
    `the route climbs a ${Math.abs(dz).toFixed(1)}-yard step at (${fmtXY(edge)}) that cannot be walked up, so the ` +
    `character stopped at the edge; force does not apply to climbs. Pick a destination on this level, or find ` +
    `the ramp/stairs.`
  );
}

/**
 * A `drop` whose foot lies under the ground (`surfaceZ`): refused forced or
 * not, since no client falls through terrain. The module's guard, not the
 * fall estimate, is what stops it. When the request's own z is below the
 * surface (more than the module's 1y), the foot is a z the request guessed.
 * The surface is the first one found looking down from the edge, which is
 * not always the ground: at the Kharanos distillery it was the floor over a
 * cellar the target was in. So the hint names both recoveries, a z on that
 * surface or the lower level's own way in, and never calls the target
 * underground (operator, 2026-11-18). When it is not, the mesh's route
 * ends under a structure whatever z is asked for (the foot is the mesh's,
 * not the request's), so the hint does not send the caller after a z.
 */
const BURIED_TARGET_MARGIN = 1.0;
function buriedFootHint(p: MovePoint, d: MoveResultData, surfaceZ: number): string {
  const edge = d.reachedPos ?? d.pos;
  const foot = edge.z + (d.dz ?? 0);
  if (!(p.z < surfaceZ - BURIED_TARGET_MARGIN)) {
    return (
      `stopped at the edge (${fmtXY(edge)}): the route ends under a structure, landing at z ${foot.toFixed(1)} ` +
      `below the surface at z ${surfaceZ.toFixed(1)}, whatever z you ask for — changing the target z will not ` +
      `help. Pick a destination at another x,y or approach from another side. force does not apply.`
    );
  }
  return (
    `stopped at the edge (${fmtXY(edge)}): the drop ahead lands at z ${foot.toFixed(1)}, under a surface at ` +
    `z ${surfaceZ.toFixed(1)}: the ground here, or a floor or roof with a level beneath it. Your target z ` +
    `${p.z.toFixed(1)} is under that surface: for a point on it, retry with its z; for one on a level beneath ` +
    `(a cellar, a cave), walk in by that level's own entrance. force does not apply.`
  );
}

export function judgeDrop(state: StateCache, d: MoveResultData): DropJudgement {
  const edge = d.reachedPos ?? d.pos;
  const dz = d.dz ?? 0;
  const height = -dz;
  const where = `(${fmtXY(edge)})`;
  if (height <= 0) {
    return { take: false, height, note: climbHint(dz, edge) };
  }
  if (d.surfaceZ !== undefined) {
    return { take: false, height, note: buriedFootHint(d.target ?? d.pos, d, d.surfaceZ) };
  }
  const h = height.toFixed(1);
  if (state.self.ghost?.value === true) {
    return { take: true, height, damage: 0, note: `took the ${h}-yard drop at ${where}: a ghost takes no fall damage` };
  }
  const health = state.self.health?.value;
  if (health === undefined) {
    return {
      take: false,
      height,
      note: `the route drops ${h} yards at ${where}, and own health is unobserved, so the fall could not be judged`,
    };
  }
  const damage = estimateFallDamage(height, health.max, d.safeFall ?? 0);
  const take = damage < DROP_BLOCK_FRACTION * health.current;
  if (take) {
    const cost =
      damage === 0
        ? `a fall under ${FALL_MIN_DAMAGE_DIST} yards does no damage`
        : `estimated fall damage ~${damage} of ${health.current} health`;
    return { take, height, damage, health, note: `took the ${h}-yard drop at ${where}: ${cost}` };
  }
  return {
    take,
    height,
    damage,
    health,
    note: `a fall of ${h} yards would deal about ${damage} damage against ${health.current} health`,
  };
}

/** The `drop` hint when the SDK judged the fall and left the character at the edge. */
export function dropRefusalHint(p: MovePoint, d: MoveResultData, j: DropJudgement): string {
  const edge = d.reachedPos ?? d.pos;
  if (j.height <= 0) return j.note;
  if (d.surfaceZ !== undefined) return buriedFootHint(p, d, d.surfaceZ);
  return (
    `the route to (${fmtXY(p)}, z ${p.z.toFixed(1)}) steps off a ledge of ${j.height.toFixed(1)} yards at ` +
    `(${fmtXY(edge)}); ${j.note}, so the character stopped at the edge. Pass { force: true } to moveTo to take ` +
    `the drop anyway, or find the ramp/stairs.`
  );
}

/** `data.status` of a move result without widening its type at the call site. */
function status_(d: MoveResultData): string {
  return d.status;
}

/**
 * One (action, status) pair of hint-bearing failures, tallied for the harness.
 *
 * The hints above ride inside the result object, so a snippet that reduces a
 * result to `.status` — the common shape — throws them away before the model
 * ever reads one: run a11 (2026-08-29) took 41 `too_far` refusals and read the
 * hint zero times. The client therefore also *records* every hint-bearing
 * failure on a channel the snippet cannot strip; the sandbox drains it and the
 * runner renders it into the snippet result. Aggregated per status rather than
 * kept per occurrence because the recipes interpolate coordinates: 41 `too_far`
 * hints are 41 distinct strings, and a per-occurrence log would deliver 41
 * lines saying one thing. `hint` is the last occurrence's — the one nearest
 * where the character actually is, and so the actionable one.
 */
export interface ActionHint {
  /** The SDK call that failed, e.g. `moveTo`. */
  action: string;
  /** The failure status, the module's word. */
  status: string;
  /** How many times this (action, status) failed since the last drain. */
  count: number;
  /** The most recent hint text for this pair. */
  hint: string;
  /** The destination of the most recent such failure, when the call had one. */
  point?: { x: number; y: number; z: number };
  /** When that most recent failure was recorded (epoch ms). */
  ts: number;
  /** The `origin` the client was given for the code that made the call, when it was given one. */
  origin?: number;
  /**
   * Set when the entry is no failure of the code that made the call, so a
   * harness tallies no refusal for it (operator, 2026-11-18); the hint still
   * reaches the harness block. `note`: a remark on a call that went ahead
   * (`long_route`). `death`: a call the character's death refused or cut
   * short (`dead`, `caster_dead`, a move or cast `interrupted` by the death).
   * Kept only while every occurrence merged into the entry was one.
   */
  nonFault?: "note" | "death";
  /**
   * A cast `interrupted` with no cause seen yet: until this moment (epoch ms)
   * the character's death may still follow and make it one (see
   * `CAST_DEATH_WINDOW_MS`). A harness holds its refusal until then.
   */
  settlesAt?: number;
}

/** Distinct (action, status, origin) triples kept between drains. A guard, never reached in practice. */
const ACTION_HINT_MAX_KEYS = 32;

/** How a tallied hint is classed beside its status: see `ActionHint.nonFault` and `ActionHint.settlesAt`. */
interface HintClass {
  nonFault?: "note" | "death";
  settlesAt?: number;
}

/** A tally of the character's death (`ActionHint.nonFault`). */
const BY_DEATH: HintClass = { nonFault: "death" };
/** A tally that is a remark on a call that went ahead (`ActionHint.nonFault`). */
const A_NOTE: HintClass = { nonFault: "note" };

/**
 * The move statuses that mean *nothing moved and no movement packet was sent*.
 * After one of these the server's last word about the character can still be a
 * `MOVEMENTFLAG_FORWARD` heartbeat from a move this request superseded, which
 * keeps `isMoving()` true and fails every later cast with
 * `SPELL_FAILED_MOVING`. `moveTo` sends the stop a client would; see the call
 * site for the trajectory this was earned from.
 *
 * Not in the set, and why: `arrived` and `interrupted` (the module sent the
 * stop itself), `stopped` (a stop is what ended it), `superseded` (a newer move
 * is walking now), `transferred` and `teleported` (the teleport's own ack is
 * the server's next movement word).
 */
const MOVE_LEAVES_NO_STOP: ReadonlySet<string> = new Set([
  "too_far",
  "no_mesh",
  "target_off_mesh",
  "start_off_mesh",
  "path_incomplete",
  "drop",
]);

/**
 * A refusal before planning (`EARLY_REFUSALS`: `rooted`, `stunned`,
 * `no_control`, `falling`, `cannot_fly`): the module sent nothing, and the verdict carries
 * no route (`pathLength`), which a walk the root stopped does. Like the
 * planning refusals it moved nothing and is remembered for a repeat
 * (`MOVE_REJECTION_MEMO_MS`: a root outlasts the window), but it sends no
 * stop: the module's root ack already told the server the character stands
 * still, a rooted client sends nothing, and a falling one has no run to stop.
 */
function rootedRefusal(data: MoveResultData): boolean {
  return EARLY_REFUSALS.has(data.status) && data.pathLength === undefined;
}

/**
 * The statuses the module answers before planning, nothing sent: a root's,
 * a falling body's and a flight the character cannot make. Read with no
 * `pathLength`; a walk a root stopped carries one.
 */
const EARLY_REFUSALS: ReadonlySet<string> = new Set(["rooted", "stunned", "no_control", "falling", "cannot_fly"]);

/** The ground's own refusals a flight could answer (a climb among them, a `path_incomplete`), for the fly note in `moveRecipe`. */
const GROUND_REFUSALS: ReadonlySet<string> = new Set(["path_incomplete", "target_off_mesh", "start_off_mesh", "no_mesh"]);

/** A verdict that moved nothing: a refusal at planning, or a root's. */
function refusedUnmoved(data: MoveResultData): boolean {
  return MOVE_LEAVES_NO_STOP.has(data.status) || rootedRefusal(data);
}

/**
 * How long the server's refusal of a `moveTo` stands for.
 *
 * A refusal in `MOVE_LEAVES_NO_STOP` is a planning answer about two fixed
 * things — where the character is standing and where it asked to go — so
 * re-asking the same question from the same spot inside a quarter second cannot
 * get a different answer. It can get a great deal of traffic: one 25-second
 * snippet re-issued one refused destination 4014 times (~160/s), which is 4014
 * requests through the module's bridge for a verdict the SDK already had. The
 * repeat is answered from the remembered one instead. Nothing new appears on
 * the model surface: the result is the verdict the server gave, in the same
 * shape with the same hint, and the hint tally counts the call as the failure it
 * is. The window is short on purpose — it bounds a loop without ever standing in
 * for an answer the world could have changed, and the world is not observed from
 * here to decide that.
 *
 * The remembered answer is given when the window runs out, not at once: an
 * instant answer turned the same loop into a hot loop inside the sandbox — a
 * background routine re-asked a `drop` some 2.07M times in 35 s, ~60,000 calls
 * a second, taking the CPU the other snippets and runs share. Answered at the
 * window's end, a loop that re-asks runs at most once per window, and the call
 * after it is a fresh question that goes to the wire.
 */
const MOVE_REJECTION_MEMO_MS = 250;

/**
 * How close two points must be to be the same point, in yards: the destination
 * asked for, and where the character is standing. Tight, because "has not moved"
 * has to mean it — a character that walked even a step is asking a different
 * question, and server positions are exact, not jittery.
 */
const MOVE_REJECTION_MEMO_EPSILON = 0.1;

/** Same point within `MOVE_REJECTION_MEMO_EPSILON` on all three axes. */
function samePointish(a: Point3, b: Point3): boolean {
  return (
    Math.abs(a.x - b.x) <= MOVE_REJECTION_MEMO_EPSILON &&
    Math.abs(a.y - b.y) <= MOVE_REJECTION_MEMO_EPSILON &&
    Math.abs(a.z - b.z) <= MOVE_REJECTION_MEMO_EPSILON
  );
}

/**
 * What an `arrived` with `meshZ` means. Within 3y the mesh corrected a stale
 * z and the agent should quote the mesh's value. Further *above* the request
 * it is the same correction at a larger scale: the z asked for was under the
 * ground, the core's own normalization could not see the surface from there,
 * and the module ended the walk at the mesh's height instead (PROTOCOL.md,
 * `arrived`) — the character stands at the requested x,y, on the ground.
 * Further *below* the request the module's drop guard should have refused
 * the walk, so the honest reading is that the character ended a level away
 * from where it asked to go — not that its z was wrong (nav-probe c4, map
 * 369: the old one-shape hint told an agent to "quote z -6.9 next time"
 * after the mesh walked it 7.6y down a ledge).
 */
export const MESH_Z_QUOTE_BAND = 3;

/**
 * How far above or below the requested point a reported mesh point lies,
 * as a clause, when it is a different level: past MESH_Z_QUOTE_BAND, the
 * same band that tells a stale z from a level away on an arrival. Within it
 * the gap is the request's own z slack and says nothing, so it is omitted.
 * A `path_incomplete` whose 2D end looked 0.4y from its target (by the
 * Deadmines entrance) had ended on the hillside 23y over it.
 */
export function heightGap(dz: number): string {
  if (Math.abs(dz) <= MESH_Z_QUOTE_BAND) return "";
  return `, ${Math.round(Math.abs(dz))}y ${dz > 0 ? "above" : "below"} the point asked for`;
}
/**
 * The `arrived` hint for a `meshZ`, its numbers read off where the character
 * ended (`endZ`, the arrival's own position) as well as the mesh's z: the
 * "ended N yards below" is the character's, never the mesh's. A character
 * that does not stand on that z (more than the band over it: swimming over
 * the bed under the water, the z the mesh settled) is not on that ground at
 * all, so no hint is made of it (undefined): a swimmer held at z -18.1 over
 * Blackfathom's flooded temple, asked for -19.5, was told the ground was at
 * -22.6 and that it had ended 3.1 yards below, on another level.
 */
export function meshZHint(point: { x: number; y: number; z: number }, meshZ: number, endZ: number = meshZ): string | undefined {
  if (endZ - meshZ > MESH_Z_QUOTE_BAND) return undefined;
  const dz = meshZ - point.z;
  const below = point.z - endZ;
  const head = `arrived at (${fmtXY(point)}), but the ground there is at z ${meshZ.toFixed(1)}, not ${point.z.toFixed(1)}.`;
  if (Math.abs(dz) <= MESH_Z_QUOTE_BAND || below <= MESH_Z_QUOTE_BAND) {
    if (dz > MESH_Z_QUOTE_BAND) {
      return (
        `arrived on the ground at (${fmtXY(point)}, z ${meshZ.toFixed(1)}); the requested z ${point.z.toFixed(1)} ` +
        `was ${dz.toFixed(1)} yards underground.`
      );
    }
    return `${head} The mesh owns z; quote ${meshZ.toFixed(1)} for this spot next time.`;
  }
  return (
    `${head} The character ended ${below.toFixed(1)} yards below the requested point — a different ` +
    `level, not a stale z: the z passed to moveTo is not what put it there. Check state.self.position before ` +
    `the next move; if this is the wrong level, find the ramp/stairs rather than re-quoting a z.`
  );
}

/**
 * The `target_off_mesh` reading that fits a transport platform: the point is
 * where a car in view has been observed docking (`WB_TRANSPORT_PROGRESS`
 * with `docked: true`, kept on `state.nearby.*.transport.docks`) and the car
 * is not there now — an empty rail bed is not walkable, so the generic "pick
 * a floor" advice would send the agent away from the one place boarding
 * works. Undefined when no known transport docks within 12y of the point,
 * in which case the generic hint stands.
 */
function transportDockHint(state: StateCache, point: MovePoint): string | undefined {
  for (const obj of state.nearby.values()) {
    const t = obj.transport?.value;
    if (!t || obj.objectType?.value !== "gameObject") continue;
    if (!t.docks.some((k) => distance2d(k, point) <= 12)) continue;
    const name = obj.name?.value ?? `transport ${obj.entry?.value ?? "?"}`;
    const at = obj.position?.value;
    // The module reports a car only while it is within view range of the
    // character, so a car that has left it is where it was last seen.
    const where =
      at === undefined
        ? "its position has not been reported yet"
        : t.inRange !== true
          ? `it is too far away to be reported, last seen at (${fmtXY(at)})`
          : t.docked === true
            ? `it is docked at the other end, (${fmtXY(at)})`
            : `it is moving, now at (${fmtXY(at)})`;
    const clock =
      t.periodMs !== undefined && t.inRange === true
        ? ` ${Math.round(t.progressMs / 1000)}s into its ${Math.round(t.periodMs / 1000)}s cycle`
        : "";
    return (
      `(${fmtXY(point)}) is where ${name} (guid ${obj.guid}) docks, and the car is not there now: ${where}${clock}. ` +
      `The empty rail bed is not walkable, so this is not a z problem. Wait until the car's row in ` +
      `state.units({ type: "gameObject" }) reads docked: true near this point (or watch WB_TRANSPORT_PROGRESS), ` +
      `then moveTo the car's guid or this point again; once aboard, state.self.position follows the ride.`
    );
  }
  return undefined;
}

function fmtXY(p: { x: number; y: number }): string {
  return `${p.x.toFixed(1)}, ${p.y.toFixed(1)}`;
}

/**
 * How far a walk toward `point` got, from `from` to `at`: the words a timed-out
 * or abandoned `moveTo` uses, and the ones `killTarget` keeps for an approach
 * that ran out its clock.
 */
function walkProgress(
  from: Point3 | undefined,
  at: Point3 | undefined,
  point: { x: number; y: number },
  routeYards?: number,
  etaMs?: number,
): string {
  const covered = at !== undefined && from !== undefined ? distance2d(from, at) : undefined;
  const remaining = at !== undefined ? distance2d(at, point) : undefined;
  const route =
    routeYards === undefined
      ? ""
      : ` in a straight line, on a route of ~${Math.round(routeYards)}y (${
          etaMs !== undefined
            ? `about ${Math.round(etaMs / 1000)}s at the character's own pace`
            : `about ${Math.round(routeYards / RUN_SPEED_YPS)}s at ${RUN_SPEED_YPS}yd/s`
        })`;
  return covered !== undefined && remaining !== undefined
    ? `~${Math.round(covered)}y covered, ~${Math.round(remaining)}y still to go to (${fmtXY(point)})${route}`
    : `no position was observed for it (target (${fmtXY(point)}))${route}`;
}

/**
 * The note on a move longer than the caller's remaining budget: judged by how
 * long the module's walker takes over its route (`etaMs`: swim speed in deep
 * water, run speed elsewhere, a mount's or a ghost's speed included) when it
 * says so, else by the route's length (`pathLength`, yards) at the base run
 * speed, else by the straight line; undefined when the walk fits. It never
 * changes or caps the move, only says that awaiting it does not fit one
 * snippet. The estimate is the SDK's own input: the note states a time, never
 * the field.
 */
export function walkBudgetNote(
  straightYards: number,
  routeYards: number | undefined,
  budgetMs: number,
  etaMs?: number,
): string | undefined {
  const yards = routeYards ?? straightYards;
  const walkMs = etaMs ?? (yards / RUN_SPEED_YPS) * 1000;
  if (walkMs <= budgetMs) return undefined;
  const what =
    routeYards === undefined
      ? `this move is ~${Math.round(straightYards)}y in a straight line`
      : `this move's route is ~${Math.round(routeYards)}y (~${Math.round(straightYards)}y in a straight line)`;
  const pace = etaMs !== undefined ? "at the character's own pace" : `at a base run speed of ${RUN_SPEED_YPS}yd/s`;
  return (
    `${what} — about ${Math.round(walkMs / 1000)}s ${pace}, and the caller ` +
    `had ~${Math.round(budgetMs / 1000)}s of its budget left when it was issued. Awaiting a move this long does ` +
    `not fit one snippet: dispatch it with sdk.moveToAsync(target) or from a background routine, then poll ` +
    `state.self.position.`
  );
}

/**
 * A route is "far longer than the straight line" when it is at least this many
 * times the straight line and at least `LONG_ROUTE_EXTRA_YARDS` longer: the
 * ratio alone would flag a 12y walk round a 4y wall.
 */
const LONG_ROUTE_FACTOR = 3;
const LONG_ROUTE_EXTRA_YARDS = 100;

/**
 * The note on a dispatched walk whose route is far longer than the straight
 * line to its target (the Moonbrook graveyard is ~30y from the Deadmines
 * portal pit and ~870y from it on foot, round through the mine): both
 * numbers, and the time when the module said it. A fact about this walk, not
 * a strategy; undefined for an ordinary route.
 */
export function longRouteNote(
  point: { x: number; y: number },
  straightYards: number,
  routeYards: number,
  etaMs?: number,
): string | undefined {
  if (routeYards < straightYards * LONG_ROUTE_FACTOR || routeYards - straightYards < LONG_ROUTE_EXTRA_YARDS) {
    return undefined;
  }
  const time =
    etaMs !== undefined
      ? `about ${Math.round(etaMs / 1000)}s at the character's own pace`
      : `about ${Math.round(routeYards / RUN_SPEED_YPS)}s at ${RUN_SPEED_YPS}yd/s`;
  return (
    `the walkable route to (${fmtXY(point)}) is ~${Math.round(routeYards)}y though it is ~${Math.round(straightYards)}y ` +
    `away in a straight line (${time}): the walk goes the long way round.`
  );
}

/**
 * `moveToAsync`'s answer: the module's ack, and the long-route note when the
 * route earns one — or, when the move's verdict was already in by the time
 * the ack resolved and it is a refusal (`too_far`, `drop`, `target_off_mesh`,
 * …), that verdict: `ok: false` with its `status` and the same hint the
 * harness block carries. Nothing moved; `moveId` names the `WB_MOVE_RESULT`
 * it came from. A move refused before anything was sent (`dead`,
 * `unknown_target`) answers as `moveTo` does, with no `moveId`.
 */
export type MoveToAsyncResponse =
  | (MoveToResponse & { readonly hint?: string })
  | {
      readonly ok: false;
      readonly action: string;
      readonly moveId: number;
      readonly status: string;
      /** `path_incomplete` and `drop`: the point the hint names, as `MoveResult.reachedPos`. */
      readonly reachedPos?: Point3;
      /** `path_incomplete` at a door the server holds shut, as `MoveResult.door`. */
      readonly door?: MoveDoor;
      /** The character swims where it stands, as `MoveResult.swimming`. */
      readonly swimming?: true;
      readonly hint?: string;
    }
  | { readonly ok: false; readonly status: "dead" | "unknown_target"; readonly hint: string; readonly action?: undefined; readonly moveId?: undefined };

export interface WaitForTransferOptions {
  /** How long to wait for `SMSG_NEW_WORLD`, in ms. Default 15000: a far teleport is a few server ticks. */
  timeout?: number;
  /** When given, arriving on any other map is reported as `wrong_map` rather than success. */
  expectMap?: number;
  /**
   * Only consider transfer packets with `seq > sinceSeq`. Default: the
   * stream position when the call is made, so a transfer that already
   * completed earlier cannot be mistaken for this one. `moveTo` passes the
   * position from before its move, because `SMSG_NEW_WORLD` can land before
   * the `WB_MOVE_RESULT` that says `transferred`.
   */
  sinceSeq?: number;
}

/**
 * The outcome of waiting for a map transfer — returned, never thrown, for the
 * same reason as `MoveResult`: every arm is the game answering, and
 * the bounded-wait statuses the navigation plan asks for (`waiting`, `wrong_map`)
 * are answers too, not absences.
 */
export type TransferResult =
  | {
      readonly ok: true;
      readonly status: "transferred";
      /** Server-announced arrival map and point (`SMSG_NEW_WORLD`), now on `state.self.position`. */
      readonly to: WorldPosition;
      readonly seq: number;
      readonly ts: number;
    }
  | {
      readonly ok: false;
      readonly status: "aborted";
      readonly toMap: number;
      /** `TransferAbortReason` as the server sent it (`SMSG_TRANSFER_ABORTED.reason`). */
      readonly reason: number;
      readonly seq: number;
      readonly ts: number;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      /**
       * The portal refused in words (`SMSG_AREA_TRIGGER_MESSAGE`: a dungeon's
       * level gate, a closed instance, a raid without a raid group); no
       * transfer started. `text` is the server's first line.
       */
      readonly status: "refused";
      readonly text: string;
      readonly seq: number;
      readonly ts: number;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "waiting";
      /** The destination `SMSG_TRANSFER_PENDING` announced before the deadline ran out. */
      readonly toMap: number;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "no_transfer";
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "wrong_map";
      readonly expected: number;
      readonly actual: number;
      readonly to: WorldPosition;
      readonly seq: number;
      readonly ts: number;
      readonly hint: string;
    };

export interface WaitForNearbyOptions {
  /** How long to wait, in ms. Default 10000. */
  timeout?: number;
}

export interface DeleteCharacterOptions {
  /** Defaults to the module's configured account, as `POST /session` does. */
  account?: string;
  /** How many times to send the delete. Default 8. */
  attempts?: number;
  /** Wait before the *first* attempt; the core needs a moment after logout. */
  initialDelayMs?: number;
  /** Wait between attempts. Default 3000. */
  retryDelayMs?: number;
}

export interface KillTargetOptions {
  /**
   * Give up after this many ms and return `status: "timeout"`. The walk into
   * melee range counts against it as well as the fight, so a far target can
   * spend all of it walking (`reached: false` says so). Default 25000 (25s), chosen
   * to sit under the runner's 30s snippet cap: a call that outlives the
   * snippet is abandoned mid-fight and its verdict is never seen. Raise it only
   * from a background routine, which outlives the snippet that started it.
   */
  timeout?: number;
  /** How often to re-face the target while swinging. Default 1500. */
  refaceIntervalMs?: number;
  /** How often to check whether the target has wandered out of reach. Default 6000. */
  reapproachIntervalMs?: number;
  /** Distance beyond which we walk to the target again. Default 5 yards. */
  meleeRange?: number;
  /** How often the loop looks at the world. Default 300. */
  pollIntervalMs?: number;
  /**
   * Send `attack_stop` on the way out even when the fight did not end — i.e.
   * on `timeout` and `lost`, which otherwise leave the character swinging.
   * Default false. See `KillResult.attacking`.
   */
  disengage?: boolean;
  /**
   * Break off when our own health drops below this percent of max (0-100).
   * Returns `aborted_low_health` and always disengages, because the point of
   * asking is to stop taking hits. Unobserved health never triggers it.
   */
  abortBelowHealthPct?: number;
  /**
   * Fight from up to this many yards with the ranged auto-attack a client's
   * button fires for what the ranged slot holds: Auto Shot (spell 75) for a
   * bow, gun or crossbow (Shoot, 3018, for a class without Auto Shot), Shoot
   * (5019) for a wand, Throw (2764) for a thrown weapon. The approach stops
   * within `range` of the target, and the loop walks closer when the target
   * moves beyond it, or when no shot has gone off for `reapproachIntervalMs`
   * with the target in range (most often something in the line of sight,
   * which only the server can tell). Inside melee reach the server holds
   * Auto Shot and stops Shoot (3018) and Throw (their minimum range), so
   * while the target is there the fight swings in melee instead, as a
   * client's auto-attack carries on while Auto Shot waits, and once the
   * target is beyond melee reach it stops swinging and shoots again. A wand
   * keeps shooting in melee and never swings. The result's `attack` names
   * the ranged attack, `shots` counts its shots and `swings` the melee
   * swings. A spell you cast during the fight stops Shoot and Throw (not
   * Auto Shot), and the loop starts them again once nothing of yours is
   * casting. An
   * empty ranged slot, an attack for it not in your spellbook, or a bow, gun
   * or crossbow with no ammunition set is refused as `no_ranged_attack`, with
   * nothing sent. Without `range` the fight is melee.
   */
  range?: number;
}

/** What every `KillResult` carries, whatever the outcome. */
interface KillResultFacts {
  /** The target's guid, in the same opaque decimal-string form state uses. */
  readonly guid: string;
  readonly swings: number;
  /** Our own health as a percent of max at exit; `undefined` when unobserved. */
  readonly healthPct: number | undefined;
  /**
   * Whether we left auto-attack running. The server keeps swinging from a
   * single `CMSG_ATTACKSWING` until it is cancelled, and cancelling it while
   * both combatants are alive is how a character gets killed standing still —
   * so a fight that has not ended is left armed unless `disengage` was asked
   * for. Call `attackStop()` when you actually want to break off.
   */
  readonly attacking: boolean;
  /**
   * Whether the character was within `meleeRange` of the target at any point
   * in this call, by the cached positions. `false` when it never was, and when
   * the positions were never both observed.
   */
  readonly reached: boolean;
  /**
   * Yards to the target at exit, in x/y as `meleeRange` is measured, to 0.1y;
   * `undefined` when either position is unobserved.
   */
  readonly distance: number | undefined;
  /** One line about how it ended and what state the character was left in. */
  readonly detail: string;
  /** With `range`: the ranged auto-attack the fight used. Absent from a melee fight. */
  readonly attack?: { readonly spellId: number; readonly name: string };
  /** With `range`: the shots that went off (our own `SMSG_SPELL_GO` of `attack`); `swings` counts its melee swings. */
  readonly shots?: number;
}

/**
 * How a fight ended, as a value.
 *
 * `killed` is the target's own observed health reaching zero — the thing a
 * player watches the health bar for. The failures are deliberately coarse, and
 * in particular there is no `evaded`: a creature resetting is not separately
 * observable on this whitelist (no packet says "evade"; the tells a player
 * reads are the mob running off and healing, which is exactly what `timeout`
 * and `lost` already cover). Naming a status the module never uttered would put
 * an SDK invention where only the world's words belong. `aborted_low_health` is
 * the one status that reports *our* decision rather than the world's, and it
 * says so.
 */
export type KillResult =
  | ({ readonly ok: true; readonly status: "killed" } & KillResultFacts)
  | ({
      readonly ok: false;
      /**
       * `player_died` — we died. `lost` — it left view alive. `timeout` — still
       * up. `aborted_low_health` — we broke off at `abortBelowHealthPct`.
       * `dead` — we were already dead (a corpse or a ghost) and nothing was sent.
       * `no_ranged_attack` — `range` was asked with nothing to shoot; nothing
       * was sent, and `detail` says why.
       */
      readonly status: "player_died" | "lost" | "timeout" | "aborted_low_health" | "dead" | "no_ranged_attack";
    } & KillResultFacts);

/** How each outcome reads, before the note and the armed/disarmed clause. */
/**
 * Straight-line yards to an object in view, rounded to 2dp — `undefined` when
 * either side's position is unobserved. The one distance every questgiver
 * failure message quotes. Module-level, not a method: it is an explanation
 * detail, not new public surface.
 */
function distanceToUnit(state: StateCache, guid: GuidArg): number | undefined {
  const obj = state.nearby.get(guidKey(guid));
  const pos = obj && pointOf(obj)?.value;
  const self = state.self.position?.value;
  if (!pos || !self) return undefined;
  return Math.round(Math.hypot(pos.x - self.x, pos.y - self.y, pos.z - self.z) * 100) / 100;
}

/** What the core treats as interaction range for a questgiver/trainer, in yards. */
const INTERACT_RANGE = 5;
/** What the core treats as interaction range for a mailbox (`GameObject::GetInteractionDistance`), in yards. */
const MAILBOX_RANGE = 10;

/**
 * The farthest an NPC or a mailbox can be, by the cached positions, and still
 * be in reach — past it an interaction helper is refused locally as `too_far`
 * instead of being sent into the server's silence. The core's reach for an
 * NPC (`GetNPCIfCanInteractWith`) is 5.5y plus the player's 1.5y combat reach
 * plus the NPC's own, which the module does not serve; the largest NPC's of
 * any role in the pinned world is 20y (27y in all). A mailbox's is 10y past
 * its model's box, about 21y from its origin at the most. The rest absorbs
 * rounding and a position that moved since its last report. A refusal this
 * ceiling gets wrong still points the right way: moveTo the NPC lands on the
 * same cached point, and the call then goes out.
 */
const INTERACT_REACH_CEILING = 30;

/** `MOVEMENTFLAG_ONTRANSPORT`: the unit rides a transport, and the world position it was sent at goes stale as the transport moves. */
const MOVEFLAG_ONTRANSPORT = 0x200;

/**
 * The yards to an NPC or a mailbox when the cache proves it is out of reach,
 * else undefined — and undefined whenever the cache cannot prove it, so the
 * call goes out as a client's would. Only a creature or a mailbox is judged:
 * a player has no NPC range (the core puts none on a player sharing a quest),
 * and any other game object's reach is its model's box, which the cache does
 * not know (a large questgiver object's can run well past 30y); a plain use
 * of one is measured otherwise, by `gameObjectUseOutOfReach`. A creature
 * riding a transport is not judged either: its cached position is where the
 * transport was when the server last sent it. Nor is anything while the
 * character sits in a vehicle, whose seat carries it without a position of
 * its own being reported.
 */
function interactOutOfReach(state: StateCache, guid: GuidArg): number | undefined {
  if (state.self.vehicle !== undefined) return undefined;
  const key = guidKey(guid);
  const obj = state.nearby.get(key);
  if (obj === undefined) return undefined;
  const type = obj.objectType?.value;
  if (type === "gameObject") {
    if (state.units({ type: "gameObject" }).find((u) => u.guid === key)?.goType !== "mailbox") return undefined;
  } else if (type !== "unit") {
    return undefined;
  }
  const moveFlags = obj.fields.get("moveFlags")?.value;
  if (typeof moveFlags === "number" && (moveFlags & MOVEFLAG_ONTRANSPORT) !== 0) return undefined;
  const distance = distanceToUnit(state, guid);
  return distance !== undefined && distance > INTERACT_REACH_CEILING ? Math.round(distance) : undefined;
}

/**
 * `GameObject::GetInteractionDistance` by type, in yards: how far past the
 * object's model box a plain use (`CMSG_GAMEOBJ_USE`) reaches. A type not
 * listed takes the core's `INTERACTION_DISTANCE`.
 */
const GO_USE_DISTANCE: Readonly<Partial<Record<GameObjectTypeName, number>>> = {
  areadamage: 0,
  questgiver: 5.5555553,
  text: 5.5555553,
  flagstand: 5.5555553,
  flagdrop: 5.5555553,
  mini_game: 5.5555553,
  binder: 10,
  chair: 3,
  barber_chair: 3,
  fishingnode: 100,
  fishinghole: 20.5,
  camera: 5,
  map_object: 5,
  dungeon_difficulty: 5,
  destructible_building: 5,
  door: 5,
  guild_bank: 10,
  mailbox: 10,
};
/** `INTERACTION_DISTANCE`, the use radius of every type `GO_USE_DISTANCE` does not list. */
const GO_USE_DEFAULT_DISTANCE = 5.5;
/**
 * The largest horizontal half-diagonal of a model box at scale 1, in yards
 * (rounded up), over every game object template of the type in the pinned
 * world: the box from the client's own `GameObjectDisplayInfo.dbc`, which
 * the cache does not hold. A type not listed has no template with a model
 * and is not judged.
 */
const GO_USE_FOOTPRINT: Readonly<Partial<Record<GameObjectTypeName, number>>> = {
  door: 398,
  button: 105,
  questgiver: 28,
  generic: 8703,
  trap: 86,
  chair: 7,
  spell_focus: 70,
  text: 4,
  goober: 79,
  camera: 2,
  map_object: 494,
  duel_arbiter: 2,
  fishingnode: 1,
  summoning_ritual: 3,
  mailbox: 2,
  do_not_use: 4,
  guardpost: 3,
  spellcaster: 12,
  meetingstone: 5,
  flagstand: 3,
  fishinghole: 6,
  flagdrop: 2,
  mini_game: 5,
  capture_point: 3,
  aura_generator: 3,
  dungeon_difficulty: 5,
  barber_chair: 2,
  destructible_building: 494,
  guild_bank: 6,
  trapdoor: 24,
};
/** `DEFAULT_COMBAT_REACH`: a player's combat reach is this times its scale (`Player::SetObjectScale`). */
const PLAYER_COMBAT_REACH = 1.5;
/** Yards past the ceiling before a use is refused locally: a self position a moment old, and rounding. */
const GO_USE_SLACK = 1;
/** `GO_FLAG_LOCKED`: the module judges such an object's lock first, and a key's use has a reach of its own. */
const GO_FLAG_LOCKED = 0x2;

/**
 * The yards to a game object and the reach a plain use of it has when the
 * cache proves the use out of that reach, else undefined and the use goes out
 * as a client's would. The core drops a `CMSG_GAMEOBJ_USE` from further away
 * without a word (`HandleGameObjectUseOpcode`), so an ack alone would say
 * nothing happened. Its test is the model's box, not a sphere: `GameObject`
 * overrides `_IsWithinDist` with `IsInRange3d`, the display's box at the
 * object's scale, turned to its facing and grown on each axis by the type's
 * interaction distance plus the player's combat reach. The cache does not
 * hold the box, so a use is refused only past the farthest any model of the
 * type reaches across the ground (`GO_USE_FOOTPRINT` at the object's scale,
 * plus the growth on both axes) — a lair's gate is opened from 9y of its
 * origin, and a door's ceiling is some 400y. `reach` is the growth, what the
 * hint calls the range. Not judged: anything whose type, scale or position
 * is unobserved, a type with no footprint, an object flagged locked (its
 * key's use is what goes out, at the key spell's own reach), a transport, an
 * object riding one, or anything while the character sits in a vehicle.
 */
function gameObjectUseOutOfReach(state: StateCache, guid: string): { distance: number; reach: number; name: string | undefined } | undefined {
  if (state.self.vehicle !== undefined) return undefined;
  const obj = state.nearby.get(guidKey(guid));
  if (obj === undefined || obj.objectType?.value !== "gameObject") return undefined;
  const view = state.units({ type: "gameObject" }).find((u) => u.guid === guidKey(guid));
  const type = view?.goType;
  if (type === undefined || type === "unknown" || type === "transport" || type === "mo_transport") return undefined;
  if (((obj.fields.get("goFlags")?.value ?? 0) & GO_FLAG_LOCKED) !== 0) return undefined;
  const moveFlags = obj.fields.get("moveFlags")?.value;
  if (typeof moveFlags === "number" && (moveFlags & MOVEFLAG_ONTRANSPORT) !== 0) return undefined;
  const goScale = obj.fields.get("scale")?.value;
  const selfScale = state.self.fields.get("scale")?.value;
  if (goScale === undefined || selfScale === undefined) return undefined;
  const footprint = GO_USE_FOOTPRINT[type];
  if (footprint === undefined) return undefined;
  const pos = pointOf(obj)?.value;
  const self = state.self.position?.value;
  const distance = distanceToUnit(state, guid);
  if (pos === undefined || self === undefined || distance === undefined) return undefined;
  const reach = (GO_USE_DISTANCE[type] ?? GO_USE_DEFAULT_DISTANCE) + PLAYER_COMBAT_REACH * selfScale;
  // The box grown by `reach` on each axis: its corner is at most the
  // footprint plus `reach` on both axes from the origin, across the ground.
  const ceiling = footprint * goScale + Math.SQRT2 * reach;
  const across = Math.hypot(pos.x - self.x, pos.y - self.y);
  return across > ceiling + GO_USE_SLACK ? { distance: Math.round(distance), reach: Math.round(reach), name: view?.name } : undefined;
}

/** The `too_far` hint every interaction helper gives, nothing having been sent. */
function tooFarHint(what: string, distance: number, range: number = INTERACT_RANGE): string {
  return `the ${what} is ${distance}y away — interact range is ~${range}y; moveTo it first`;
}

/** Whether the state cache knows `guid` as a questgiver-type game object. */
function isQuestGiverObject(state: StateCache, guid: string): boolean {
  return state.units({ type: "gameObject" }).some((u) => u.guid === guid && u.goType === "questgiver");
}

/** `UNIT_NPC_FLAG_QUESTGIVER`. */
const NPC_FLAG_QUESTGIVER = 0x2;
/** `UNIT_NPC_FLAG_REPAIR`. */
const NPC_FLAG_REPAIR = 0x1000;
/** `GAMEOBJECT_TYPE_QUESTGIVER`. */
const GO_TYPE_QUESTGIVER = 2;
/** How long the client-parity queries wait to coalesce one burst of events. */
const STATUS_QUERY_DEBOUNCE_MS = 150;

/**
 * The silence-explaining tail of a questgiver timeout, built from the distance
 * the SDK already knows.
 *
 * The core's questgiver handlers return without sending anything when the NPC
 * is out of range, is not the right NPC, or has nothing for this character —
 * one silence, three causes, and the old message listed all three with equal
 * weight. Range is the only one of the three the client can rule out locally,
 * and in every case observed in the 2026-08-22 roster it was *not* the cause:
 * laguna sat 0.1y from the giver of a quest McBride ends and spent 135 turns
 * there. So when the distance says range is fine, the message says so and
 * names what is left.
 */
function questgiverSilence(
  distance: number | undefined,
  otherCauses: string,
  nextStep: string,
  marker?: QuestGiverMarker,
): string {
  const status = marker === undefined ? "" : `${questgiverMarkerClause(marker)} `;
  if (distance === undefined) {
    return (
      `the server stays silent when the NPC is out of interact range (~${INTERACT_RANGE}y), ${otherCauses}. ` +
      `This SDK has no observed position for that guid, so it cannot tell you which — check state.units() ` +
      `for the NPC and its distance. ${status}${nextStep}`
    );
  }
  if (distance <= INTERACT_RANGE) {
    return (
      `distance: ${distance}y, inside interact range (~${INTERACT_RANGE}y) — so range is NOT the cause here. ` +
      `What is left: the NPC ${otherCauses}. ${status}${nextStep}`
    );
  }
  return (
    `distance: ${distance}y, and interact range is ~${INTERACT_RANGE}y — move to the NPC first ` +
    `(sdk.moveTo). If a closer attempt is also silent, the NPC ${otherCauses}. ${status}${nextStep}`
  );
}

/**
 * What the questgiver marker on an NPC says about a silent call. The marker
 * is the server's own answer to "what does this NPC have for me", received
 * before the call was made, so it names the cause the distance cannot.
 */
interface QuestGiverMarker {
  readonly name: ReturnType<typeof questGiverStatusName>;
  /** What the call needed the marker to be. */
  readonly wanted: "reward" | "available";
  readonly questId?: number;
}

function questgiverMarkerClause(m: QuestGiverMarker): string {
  const q = m.questId === undefined ? "" : ` quest ${m.questId}`;
  if (m.wanted === "reward") {
    const isReward = m.name === "reward" || m.name === "reward2" || m.name === "reward_rep";
    if (isReward) return `Its questgiver status is \`${m.name}\`, so it does end a quest that is complete — if the turn-in of${q} stays silent, the quest it ends is a different one.`;
    if (m.name === "incomplete") return `Its questgiver status is \`incomplete\`, not \`reward\` — it ends a quest in your log whose objectives are not done yet; check state.quest(id).objectives.`;
    return `Its questgiver status is \`${m.name}\`, not \`reward\` — it is not${q}'s ender (or the quest is not complete).`;
  }
  const offers = m.name === "available" || m.name === "available_rep" || m.name === "low_level_available" || m.name === "low_level_available_rep";
  if (offers) return `Its questgiver status is \`${m.name}\`, so it is offering something, yet no quest window came back — check events.recent() for what did arrive.`;
  if (m.name === "none") return `Its questgiver status is \`none\` — the server says it has no quest for you right now.`;
  return `Its questgiver status is \`${m.name}\`, not \`available\` — it has nothing on offer for you right now.`;
}

/** The observed questgiver marker of a unit, named, or undefined when none was observed. */
function questgiverMarkerOf(state: StateCache, guid: GuidArg, wanted: "reward" | "available", questId?: number): QuestGiverMarker | undefined {
  const raw = state.nearby.get(guidKey(guid))?.questGiver?.value;
  if (raw === undefined) return undefined;
  return { name: questGiverStatusName(raw), wanted, questId };
}

/**
 * The observed questgiver marker of a unit, only when it is newer than every
 * change the cache has seen to what the server computes a marker from: the
 * quest log's slots (a quest entering or leaving it, or its state changing),
 * our own level, and `exchangeSeq`, the latest quest exchange the fields may
 * not show yet (`Client.questExchangeSeq`). The client re-asks for every
 * marker when the log changes, so an older marker may be about to change —
 * finishing the last objective and turning in at once is the common case,
 * and turning in and asking the same NPC for the next quest of its chain at
 * once is the other. The second is why the fields alone are not enough: the
 * turn-in's SMSG_QUESTGIVER_QUEST_COMPLETE resolves `turnInQuest` a world
 * tick before the slot clears, so a call made straight after it saw the
 * pre-turn-in `reward` as current (run-20261020-041059 lost quests 15, 3101
 * and 6 that way). The NPC's own faction counts as well: the core answers
 * `none` for a creature hostile to us whatever it has
 * (`HandleQuestgiverStatusQueryOpcode`), and nothing re-asks when a
 * scripted NPC turns friendly — Balos Jacken surrenders to faction 35 with
 * quest 1286 complete, and his `none` from the fight refused a turn-in the
 * server took (fleet-codex-sol-61-freeplay-gpt-6-1-sol-20261018-a3).
 * Undefined when no marker was observed or it is older than such a change.
 * The comparison is by `seq`, which restarts with every session; the cache
 * drops every marker at login, so none from an earlier session is compared,
 * and re-dates these fields to the login, so none of theirs is either.
 */
function freshQuestgiverMarkerOf(
  state: StateCache,
  guid: GuidArg,
  exchangeSeq: number,
  wanted: "reward" | "available",
  questId?: number,
): QuestGiverMarker | undefined {
  const unit = state.nearby.get(guidKey(guid));
  const observed = unit?.questGiver;
  if (observed === undefined) return undefined;
  let changed = Math.max(exchangeSeq, unit?.fields.get("faction")?.seq ?? -1);
  for (const [key, field] of state.self.fields) {
    if (isQuestGiverMarkerInput(key)) changed = Math.max(changed, field.seq);
  }
  return observed.seq > changed ? { name: questGiverStatusName(observed.value), wanted, questId } : undefined;
}

/**
 * Events that say a questgiver marker may have moved before the self fields
 * do: the turn-in receipt (the slot clears on the next update), a level-up
 * (the level field likewise), and a quest failing. Each is followed by a
 * field change, so the dating they add lasts no longer than the fields'
 * own would, and the log change earns a marker refresh as usual. Kill and
 * item credit are left out: most of it moves no marker, earns no refresh,
 * and would switch the pre-checks off until the NPC came back into view;
 * the credit that completes a quest flips the complete bit, which dates the
 * marker through the fields.
 */
const QUEST_EXCHANGE_EVENTS: ReadonlySet<string> = new Set([
  "SMSG_QUESTGIVER_QUEST_COMPLETE",
  "SMSG_LEVELUP_INFO",
  "SMSG_QUESTGIVER_QUEST_FAILED",
  "SMSG_QUESTUPDATE_FAILED",
]);

/**
 * Actions that change the quest log with no event of their own before the
 * field update: an accept and an abandon are acked when queued, and the slot
 * changes a world tick later. Choosing a reward is here as well, although
 * its receipt dates the marker too.
 */
const QUEST_EXCHANGE_ACTIONS: ReadonlySet<ActionBody["action"]> = new Set([
  "quest_accept",
  "quest_choose_reward",
  "quest_abandon",
]);

/**
 * The markers that say no quest this NPC ends is ready to turn in: `none`
 * (it ends nothing in the log) and `incomplete` (it ends a quest whose
 * objectives are not done). A `reward` from any quest it ends would outrank
 * either one.
 */
const TURN_IN_NOT_READY: ReadonlySet<QuestGiverStatusName> = new Set(["none", "incomplete"]);

/**
 * Record the measured distance on a timeout so a caller can branch on it
 * without parsing the message. Any other error passes through untouched.
 */
function withDistance<E>(error: E, distance: number | undefined): E {
  if (error instanceof EventTimeoutError && distance !== undefined) {
    (error as EventTimeoutError & { distance?: number }).distance = distance;
  }
  return error;
}

const KILL_DETAIL: Record<KillResult["status"], string> = {
  killed: "target died",
  player_died: "we died",
  lost: "target left view alive",
  timeout: "timed out with both alive",
  aborted_low_health: "broke off on low health",
  dead: "you are dead",
  no_ranged_attack: "no ranged attack",
};

/** `EQUIPMENT_SLOT_RANGED` (Player.h): the worn slot a bow, gun, crossbow, wand or thrown weapon sits in. */
const RANGED_SLOT = 17;

/** A ranged auto-attack: the spell a client's button for it casts. */
interface RangedAttack {
  readonly spellId: number;
  readonly name: string;
  /**
   * Whether the server holds or stops it inside melee reach (its range is
   * flagged ranged: `Spell::CheckRange` answers too_close there), so a fight
   * swings in melee instead until the target is beyond it again.
   */
  readonly heldInMelee: boolean;
}
const AUTO_SHOT: RangedAttack = { spellId: 75, name: "Auto Shot", heldInMelee: true };
const SHOOT_BOW: RangedAttack = { spellId: 3018, name: "Shoot", heldInMelee: true };
const SHOOT_WAND: RangedAttack = { spellId: 5019, name: "Shoot", heldInMelee: false };
const THROW: RangedAttack = { spellId: 2764, name: "Throw", heldInMelee: true };

/**
 * The ranged auto-attacks by the ranged-slot weapon's subclass (item class 2,
 * `ITEM_SUBCLASS_WEAPON_*` in ItemTemplate.h), the first one in the
 * spellbook winning. Each spell's equipped-item subclass mask in the pinned
 * client's Spell.dbc says which weapons fire it: Auto Shot (a hunter's) and
 * Shoot 3018 (anyone else's) bows, guns and crossbows, Shoot 5019 wands,
 * Throw thrown weapons. Their ranges there: Auto Shot 35y, the rest 30y, and
 * all but the wand's flagged ranged, so the core refuses them inside melee
 * reach (`Spell::CheckRange`, too_close); `Unit::_UpdateAutoRepeatSpell`
 * then holds Auto Shot and cancels the others.
 */
const RANGED_ATTACKS: ReadonlyMap<number, { readonly kind: string; readonly attacks: readonly RangedAttack[]; readonly ammo: boolean }> = new Map([
  [2, { kind: "bow", attacks: [AUTO_SHOT, SHOOT_BOW], ammo: true }],
  [3, { kind: "gun", attacks: [AUTO_SHOT, SHOOT_BOW], ammo: true }],
  [18, { kind: "crossbow", attacks: [AUTO_SHOT, SHOOT_BOW], ammo: true }],
  [19, { kind: "wand", attacks: [SHOOT_WAND], ammo: false }],
  [16, { kind: "thrown weapon", attacks: [THROW], ammo: false }],
]);

/**
 * Whether the character is left swinging. Only an ended fight disarms, unless
 * the caller asked to disengage; an outcome we never reached (the helper threw)
 * counts as "still fighting".
 */
function leavingArmed(status: KillResult["status"] | undefined, disengage: boolean): boolean {
  if (disengage) return false;
  return !(status === "killed" || status === "player_died" || status === "aborted_low_health");
}

/** Re-arm guards: never faster than this, never more than this many per fight. */
const REARM_MIN_INTERVAL_MS = 500;
const REARM_CAP = 20;

/** How long after the loot release a straggling `SMSG_ITEM_PUSH_RESULT` is still waited for. */
const LOOT_PUSH_GRACE_MS = 1500;

/**
 * How a client opens a chest. `CMSG_GAMEOBJ_USE` does nothing to a chest-type
 * game object (the core's `GameObject::Use` has no chest case and returns
 * silently); the client instead casts the lock's "Opening" spell at it —
 * `SPELL_EFFECT_OPEN_LOCK`, ~1s cast, interrupted by moving — and the server
 * answers the cast with the loot window. Which spell is decided by the lock's
 * type in `Lock.dbc`, which the SDK does not carry, so it tries the
 * open-hand spells in order of how many spawned chests each one fits and
 * takes the first the server accepts; a wrong one is refused before the cast
 * starts (`SMSG_CAST_FAILED`, `SPELL_FAILED_BAD_TARGETS`), costing one round
 * trip. Lock types: 13 Open Kneeling (6478), 5 Open (3365), 10 Quick Open
 * (6247), 12 Open Tinkering (6477). A herb or a vein is the same type of
 * object with a lock that asks a profession (`UnitView.requiresSkill`), and a
 * client's right-click casts that profession's spell at it (`GATHER_SPELLS`).
 */
const CHEST_OPEN_SPELLS: readonly number[] = [6478, 3365, 6247, 6477];

/**
 * The spells that open a gathering lock, by skill line, every rank: Herb
 * Gathering (182) and Mining (186). A character's book holds the rank it
 * trained; each rank opens any node its skill value reaches.
 */
const GATHER_SPELLS: Readonly<Record<number, readonly number[]>> = {
  182: [50300, 28695, 11993, 3570, 2368, 2366],
  186: [50310, 29354, 10248, 3564, 2576, 2575],
};

/** How long after a gathering cast landed its loot window may still come, in ms; the server sends both in one tick. */
const GATHER_WINDOW_MS = 1_000;

/** How long after `SMSG_SPELL_GO` a `SMSG_CAST_FAILED` is still that cast's: an effect that failed as it landed (a lock roll). */
const CAST_LANDED_MS = 500;

/** How long `lootCorpse` waits for the window of an object just used, in ms: the use and the window are one round trip. */
const OPENED_WINDOW_MS = 3_000;

/** Skinning, every rank: the one spell of ours whose loot window opens on a corpse. */
const SKINNING_SPELLS: ReadonlySet<number> = new Set([8613, 8617, 8618, 10768, 32678, 50305]);

/** `LOOT_SKINNING`: the window a skinning opens on a corpse. A corpse's others are `CMSG_LOOT`'s own, or a pickpocket's from when it lived. */
const LOOT_TYPE_SKINNING = 6;
/** SpellCastResult: the lock does not fit the spell (or the target is no lock). */
const SPELL_FAILED_BAD_TARGETS = 12;

/**
 * What the module's `409 locked` says a lock takes, as a client's tooltip
 * reads it from its own Lock.dbc (module/PROTOCOL.md, `interact`): the
 * object's entry, its key items and the lockpicking skill, when it has one.
 */
export interface LockNeeds {
  readonly entry: number | undefined;
  readonly keys: readonly number[];
  readonly lockpick: number | undefined;
}

/** The lock off a `409 locked` body; absent fields read as nothing asked. */
function lockNeedsOf(body: ErrorBody): LockNeeds {
  const b = body as { entry?: unknown; keys?: unknown; lockpick?: unknown };
  const keys = Array.isArray(b.keys) ? b.keys.filter((k): k is number => typeof k === "number") : [];
  return {
    entry: typeof b.entry === "number" ? b.entry : undefined,
    keys,
    lockpick: typeof b.lockpick === "number" ? b.lockpick : undefined,
  };
}

/**
 * A carried key that fits: the first of `keys` in the bags (`state.bag()`
 * order), else on the keyring (`state.bag().keyring`). The client finds the
 * key the same way, from its own inventory, before it uses it on the lock.
 */
function carriedKey(state: StateCache, keys: readonly number[]): BagSlotItem | undefined {
  if (keys.length === 0) return undefined;
  const fits = (i: BagSlotItem): boolean => i.itemId !== undefined && keys.includes(i.itemId);
  const bag = state.bag();
  return bag.items.find(fits) ?? bag.keyring.find(fits);
}

/** How a hint names a game object: its name quoted when the client has it, else its entry. */
function objectLabel(state: StateCache, guid: string, entry?: number): string {
  const name = state.units({ type: "gameObject" }).find((u) => u.guid === guidKey(guid))?.name;
  return name !== undefined ? JSON.stringify(name) : entry !== undefined ? `game object ${entry}` : "that object";
}

/**
 * What a lock takes, as the locked hint lists it: its key items by name where
 * the item cache has them, and lockpicking; undefined when it takes neither.
 * `usesKey` is the call that uses a fitting key the caller carries.
 */
function lockWays(state: StateCache, lock: LockNeeds, usesKey?: string): string | undefined {
  const keyName = (id: number) => {
    const n = state.items.get(id)?.value?.name;
    return n === undefined ? `item ${id}` : `${JSON.stringify(n)} (item ${id})`;
  };
  const ways: string[] = [];
  if (lock.keys.length > 0) {
    ways.push(`its key, ${lock.keys.map(keyName).join(" or ")}, which you ${usesKey === undefined ? "do not carry" : `carry: ${usesKey} uses it`}`);
  }
  if (lock.lockpick !== undefined) ways.push(`lockpicking ${lock.lockpick} (Pick Lock cast at it)`);
  return ways.length > 0 ? ways.join(", or to ") : undefined;
}

/**
 * The one sentence a lock's refusal carries: what the object is, and what
 * its lock takes — its key items by name where the item cache has them, and
 * lockpicking — or that nothing a player carries opens it. `usesKey` is the
 * call that opens it with a fitting key the caller carries, when one is
 * carried (a `castSpell` at it; `interact` and `lootCorpse` use the key
 * themselves).
 */
export function lockedHint(state: StateCache, guid: string, lock: LockNeeds, usesKey?: string): string {
  const what = objectLabel(state, guid, lock.entry);
  const ways = lockWays(state, lock, usesKey);
  return ways !== undefined
    ? `${what} is locked: it opens only to ${ways}; nothing was sent.`
    : `${what} is locked, and no key or lockpicking opens it: something in the world does; nothing was sent.`;
}

/**
 * A lock this client was told of (a `409 locked` body) for one object, and
 * whether the object carried `GO_FLAG_LOCKED` then. A lock is the template's
 * and stands; the flag is what an instance script clears to let players
 * through, so a lock learned while flagged is stale once the flag is gone.
 */
interface KnownLock {
  readonly lock: LockNeeds;
  readonly flagged: boolean;
}

/** `GO_FLAG_NOT_SELECTABLE`: a client cannot click the object, and the core ignores a use of it (`GameObject::Use`). */
const GO_FLAG_NOT_SELECTABLE = 0x10;

/**
 * The sentence a shut door's move hint ends on (`doorHint`): what opens it,
 * by what the client holds of it — its flags (locked, not selectable) and
 * the lock a refusal named. A door the client cannot click is not sent to
 * `interact`, and a lock the character cannot satisfy is said as the
 * `locked` result says it; only a door with nothing barring it is "open it
 * with interact". Nothing about levers or scripts: a client knows none.
 */
function doorOpensSentence(state: StateCache, guid: string, known: KnownLock | undefined): string {
  const use = `interact("${guid}")`;
  const flags = state.nearby.get(guidKey(guid))?.fields.get("goFlags")?.value ?? 0;
  if ((flags & GO_FLAG_NOT_SELECTABLE) !== 0) return "It cannot be clicked, so interact does not open it; find what opens it.";
  const flagged = (flags & GO_FLAG_LOCKED) !== 0;
  const lock = known !== undefined && (flagged || !known.flagged) ? known.lock : undefined;
  if (lock !== undefined) {
    if (carriedKey(state, lock.keys) !== undefined) return `It is locked, and you carry its key: ${use} uses it.`;
    // Ids, not names: the harness block holds 320 characters, and the
    // locked result names the key in full.
    const ways: string[] = [];
    if (lock.keys.length > 0) ways.push(`its key (item ${lock.keys.join(" or ")}, not carried)`);
    if (lock.lockpick !== undefined) ways.push(`lockpicking ${lock.lockpick} (Pick Lock)`);
    return ways.length > 0
      ? `It is locked: only ${ways.join(" or ")} opens it.`
      : "It is locked, and no key or lockpicking opens it: something in the world does.";
  }
  if (flagged) return `It is locked: ${use} uses its key if you carry it, or names what opens it.`;
  const shuts = doorAutoCloseMs(state, guid);
  return `Open it with ${use}${shuts ? ` (it closes again after ${seconds(shuts)})` : ""}, or find what opens it.`;
}

/** A door's auto-close time from its template (`GameObjectInfo.autoCloseMs`), when the client has it. */
function doorAutoCloseMs(state: StateCache, guid: string): number | undefined {
  const entry = state.nearby.get(guidKey(guid))?.entry?.value;
  return entry === undefined ? undefined : state.gameObjects.get(entry)?.value.autoCloseMs;
}

/** Milliseconds as a door's note says them: `3s`, `2.5s`. */
const seconds = (ms: number): string => `${Number((ms / 1000).toFixed(1))}s`;

/**
 * The note on a door a use or a cast left open: open now, and when it closes
 * again by its template's auto-close time (`autoCloseMs`; "a few seconds"
 * when the client has none, nothing when it is 0, which the core never
 * resets). In a party, that whoever is not through by then finds it shut.
 */
function doorOpenNote(door: string, autoCloseMs: number | undefined, grouped: boolean): string {
  if (autoCloseMs === 0) return `${door} is open now`;
  const when = autoCloseMs === undefined ? "after a few seconds" : `after ${seconds(autoCloseMs)}`;
  return (
    `${door} is open now; it closes again on its own ${when}, so go through at once` +
    (grouped ? "; anyone in your party not through by then finds it shut again" : "")
  );
}

/** `GO_FLAG_IN_USE`: the core holds a door or button in use until its auto-close time resets it (`SwitchDoorOrButton`). */
const GO_FLAG_IN_USE = 0x01;

/**
 * The note on a plain use of a door (`doorAfterUse`): its state before and
 * after the use, whether a use already held it open, and its auto-close time.
 */
function doorUseNote(door: string, wasOpen: boolean, open: boolean, heldOpen: boolean, shuts: number | undefined, grouped: boolean): string {
  if (open && !wasOpen) return doorOpenNote(door, shuts, grouped);
  if (!open && wasOpen) return `your use shut ${door}` + (shuts ? `; it opens again on its own after ${seconds(shuts)}` : "");
  if (!open) return `${door} still shows closed after your use; find what opens it`;
  const already = heldOpen ? `${door} is open already, held by an earlier use, so your use changed nothing` : `${door} is open already, and your use changed nothing`;
  return already + (shuts === 0 ? "" : "; go through before it closes again");
}

/** The note on a plain use of a button (`doorAfterUse`), as `doorUseNote` says a door's: pressed for open. */
function buttonUseNote(button: string, wasOpen: boolean, open: boolean, heldOpen: boolean, shuts: number | undefined): string {
  if (open && !wasOpen) return `${button} is pressed now` + (shuts ? `; it resets on its own after ${seconds(shuts)}` : "");
  if (!open && wasOpen) return `your use reset ${button}` + (shuts ? `; it is pressed again on its own after ${seconds(shuts)}` : "");
  if (!open) return `${button} still shows unpressed after your use`;
  return heldOpen ? `${button} is pressed already, held by an earlier use, so your use changed nothing` : `${button} is pressed already, and your use changed nothing`;
}
/** Loot slot types the auto-loot sequence stores: ALLOW_LOOT (0) and OWNER (4). */
const isStorableSlot = (i: { slotType: number }): boolean => i.slotType === 0 || i.slotType === 4;
/** The raw trade opcodes whose effect a client's own window shows and no packet echoes (`StateCache.tradeSent`). */
const TRADE_OWN_OPCODES: ReadonlySet<string> = new Set(["CMSG_INITIATE_TRADE", "CMSG_SET_TRADE_ITEM", "CMSG_CLEAR_TRADE_ITEM", "CMSG_SET_TRADE_GOLD"]);
/** `LOOT_SLOT_TYPE_ROLL_ONGOING`: the slot is up for a group roll and cannot be looted until it ends. */
const LOOT_SLOT_ROLL_ONGOING = 1;

/**
 * The open roll frames in a sentence, with the vote's call shape: a roll the
 * server opened is otherwise one `slotType: 1` in a loot window and a row in
 * `state.pendingRolls()`, and four of five party members never found either
 * (the 2026-10-21 Deadmines party: the mage voted through raw
 * `CMSG_LOOT_ROLL`). The seconds left are as of `now`; the deadline is the
 * frame's own. An unvoted frame passes at its deadline: the core counts only
 * need and greed votes (`Group::CountTheRoll`, "who didn't vote ... he will
 * pass").
 */
function openRollsHint(rolls: readonly PendingRoll[], now: number): string {
  const rows = rolls.map(
    (r) => `${JSON.stringify(r.name ?? `item ${r.itemId}`)} (${r.allowed.join("/")}, ${Math.max(0, Math.round((r.deadline - now) / 1000))}s left)`,
  );
  // The call names no button: which one to press is the model's to choose.
  const first = rolls[0]!;
  const which = first.name === undefined ? String(first.itemId) : JSON.stringify(first.name);
  return (
    `${rolls.length === 1 ? "a group loot roll is open on" : `${rolls.length} group loot rolls are open on`} ${rows.join(", ")}: ` +
    `vote with await sdk.lootRoll(${which}, choice), choice one of the buttons listed. ` +
    `state.pendingRolls() holds each frame and its deadline; a frame left unvoted at its deadline counts as a pass`
  );
}

/**
 * How a door or button stands after a cast at it went off: `open` is its
 * state as every client in range is sent it (`GAMEOBJECT_BYTES_1`), and
 * `note` says it in a sentence. Absent when the cast's end was not heard.
 */
export interface OpenedFields {
  readonly open?: boolean;
  readonly note?: string;
  /** A door's auto-close time in ms, as its template gives it (`GameObjectInfo.autoCloseMs`), when the client has it. */
  readonly autoCloseMs?: number;
}

/** A cast at a door or button that did not go off (`castSpell` at one, a key's use by `interact`). */
export type OpeningCastFailed = {
  readonly ok: false;
  readonly status: "cast_failed";
  readonly spellId: number;
  /** Raw `SpellCastResult` code from `SMSG_CAST_FAILED` or `SMSG_SPELL_FAILURE`. */
  readonly result: number;
  /** The code's name: `interrupted`, `already_open`, `moving`, … */
  readonly reason: string | undefined;
  readonly hint: string;
};

/** How a cast at a door or button ended (`WrathClient.openingCastEnd`). */
type OpeningEnd =
  | { readonly kind: "silent" }
  | { readonly kind: "refused"; readonly result: number }
  | { readonly kind: "failed"; readonly result: number; readonly reason: string | undefined; readonly castMs: number }
  | { readonly kind: "went"; readonly open: boolean | undefined };

/** `GO_STATE_READY`: a door or button at rest, shut (byte 0 of `GAMEOBJECT_BYTES_1`); 0 and 2 are its open states. */
const GO_STATE_READY = 1;

/**
 * How long after a cast at a door has gone off its state is waited for, in
 * ms. The core opens it inside the cast's own effect (`Spell::EffectOpenLock`
 * through `GameObject::UseDoorOrButton`), so the values update follows at
 * once; this only bounds the socket.
 */
const DOOR_STATE_MS = 1_500;

/**
 * Why a cast at a door or button did not open it, said for the one case:
 * `what` is the key or spell, `door` the object. An interrupt names no cause
 * on the wire; a move this client sent during the cast is the one it can
 * tell (`moved`), and the cast time is the start's own.
 */
function openingFailedHint(what: string, door: string, reason: string | undefined, result: number, moved: boolean, castMs: number): string {
  const head = `${what} did not open ${door}`;
  if (reason === "already_open") return `${head}: it is open already (already_open); go through before it closes again`;
  if (reason === "interrupted") {
    const secs = castMs > 0 ? ` ${Math.round(castMs / 1000)}s` : "";
    return moved
      ? `${head}: the${secs} cast was interrupted because you moved during it; stand still until the call returns`
      : `${head}: the${secs} cast was interrupted, and the server names no cause; a hit or an interrupt effect ends some casts`;
  }
  const meaning = reason === undefined ? undefined : CAST_FAILURE_MEANING[reason];
  return `${head}: the server refused the cast (${reason ?? `code ${result}`}${meaning === undefined ? "" : `: ${meaning}`})`;
}

/**
 * `interact(guid)`: the ack, on a door with `open` and `note` saying how it
 * stands after the use and when it closes again (`autoCloseMs`); on a chest, a refusal with the way that works
 * (the opcode would be dropped); on a locked door or button, the key's use
 * when one is carried (`key` names it), answered when its cast has ended:
 * `open` and `note` say how the object stands after it, or the cast's
 * failure (`cast_failed`, the interrupt or the server's refusal) or the
 * item's (`refused`); else a `locked` refusal with what the lock takes;
 * `too_far` when the cached positions put the object past the reach the
 * server measures a use by (`distance`, in yards). Nothing is sent on a
 * `chest`, `locked` or `too_far` refusal.
 */
export type InteractResult =
  | (ActionResponse & OpenedFields & { readonly key?: number })
  | { readonly ok: false; readonly status: "chest"; readonly hint: string }
  | { readonly ok: false; readonly status: "too_far"; readonly distance: number; readonly hint: string }
  | ({ readonly ok: false; readonly status: "locked"; readonly hint: string } & LockNeeds)
  | Extract<UseItemResult, { ok: false; status: "cast_failed" | "refused" }>;

export interface LootOptions {
  /** How long to wait for the loot window / release, in ms. Default 10000. */
  timeout?: number;
}

/** One item confirmed *stored* by `SMSG_ITEM_PUSH_RESULT` — in the bag, not merely seen. */
export interface StoredLootItem {
  readonly itemId: number;
  readonly count: number;
}

/**
 * What a client's error line says for each `LootError`, as the hint of a
 * `refused` loot. Short and concrete: the code names the one thing to change.
 */
const LOOT_REFUSED_HINTS: Record<LootErrorName, string> = {
  didnt_kill: "loot refused: not yours to loot; it was tagged by someone else or has already been looted",
  too_far: "loot refused: too far away; move within reach of the corpse and retry",
  bad_facing: "loot refused: not facing it; face the corpse and retry",
  locked: "loot refused: someone else is looting it; wait and retry",
  not_standing: "loot refused: stand up first",
  stunned: "loot refused: stunned; wait for it to wear off",
  player_not_found: "loot refused: that player was not found",
  play_time_exceeded: "loot refused: play-time limit reached",
  master_inv_full: "loot refused: that player's bags are full",
  master_unique_item: "loot refused: that player already has too many of that item",
  master_other: "loot refused: that item cannot be given to that player",
  already_pickpocketed: "loot refused: its pockets were already picked",
  not_while_shapeshifted: "loot refused: not while shapeshifted; cancel the form and retry",
  unknown: "loot refused: the server sent a LootError code this SDK does not name",
};

/**
 * Why `none_stored`: the inventory refusals the server sent while the window
 * was open (a full bag is `SMSG_INVENTORY_CHANGE_FAILURE` per slot it could
 * not store), each named once as the client would show it. With none, that
 * the server gave no reason.
 */
function noneStoredHint(shown: number, refusals: readonly number[]): string {
  const head = `the loot window showed ${shown} item${shown === 1 ? "" : "s"} and none entered your bags`;
  const said = [...new Set(refusals)].map((code) => `${inventoryResultText(code) ?? "inventory error"} (inventory result ${code})`);
  if (said.length === 0) return `${head}, and the server gave no reason; they are still there to loot`;
  return `${head}: ${said.join("; ")}, so they are still there to loot`;
}

/**
 * What the cache can say about a loot the server never answered: the core
 * drops `CMSG_LOOT` without a word from a dead character and for anything
 * but a creature, and the rest is what a client would check: is it in view,
 * how far, does it show as lootable.
 */
function lootSilenceNote(state: StateCache, guid: string): string {
  if (state.self.dead) {
    return "you are dead, and the server ignores a loot from a dead character";
  }
  const obj = state.nearby.get(guidKey(guid));
  if (obj === undefined) return `${guid} is not in view`;
  const name = obj.name?.value ?? guid;
  const type = obj.objectType?.value;
  if (type === "player" || type === "corpse") return `${name} is a ${type}, and the server opens this window only on a creature's corpse`;
  if (type !== undefined && type !== "unit") return `${name} is a ${type}: only using it (interact for an object, the spell aimed at it for an item) opens its window`;
  const row = state.units().find((u) => u.guid === guidKey(guid));
  const distance = distanceToUnit(state, guid);
  const facts = [
    distance === undefined ? undefined : `${Math.round(distance)}y away`,
    row?.dead === false ? "alive" : undefined,
    row?.lootable === false ? "not showing as lootable (state.units() lootable)" : undefined,
  ].filter((f): f is string => f !== undefined);
  return facts.length === 0 ? `${name} is in view` : `${name} is ${facts.join(", ")}`;
}

/**
 * What a corpse actually gave up. `items` are the pushes the server confirmed
 * with `SMSG_ITEM_PUSH_RESULT` — reporting the loot *window* contents as a
 * success would call a possible no-op "looted", which is exactly the silent
 * wrong behavior the softening policy forbids (and exactly what happened while the module's
 * auto-loot replay was broken: window shown, nothing stored, `ok: true`).
 *
 * - `looted`: at least one item was stored, or the window held only gold.
 * - `empty`: the server closed the window at once — nothing was on the corpse.
 * - `none_stored`: the window showed items but not one entered the bag
 *   (bags full, or the items were not ours to take); `window` says what was
 *   shown, and `hint` the inventory refusal the server sent, if it sent one.
 * - `refused`: the server answered with the refusal form of
 *   `SMSG_LOOT_RESPONSE` instead of a window — too far, not ours to loot,
 *   someone else looting it, and so on (`LOOT_ERROR_NAMES`). Nothing opened,
 *   so nothing is left to release.
 */
export type LootResult =
  | {
      readonly ok: true;
      readonly status: "looted";
      readonly gold: number;
      readonly items: readonly StoredLootItem[];
      /** What the window showed, including anything that was not stored. */
      readonly window: readonly LootItemData[];
      /** When a window slot is up for a group roll (`slotType` 1): the open roll frames and how to vote on them. */
      readonly hint?: string;
    }
  | { readonly ok: false; readonly status: "empty"; readonly gold: 0; readonly items: readonly [] }
  | {
      /** A chest none of the open spells could open: the server refused every cast. */
      readonly ok: false;
      readonly status: "not_opened";
      readonly gold: 0;
      readonly items: readonly [];
      /**
       * SpellCastResult code of the last refusal (12 = bad targets: no open-hand lock type fits);
       * for a key used on a locked chest, the key's refusal as `useItem` reports it.
       * Absent when nothing was sent (a node of a profession you do not have).
       */
      readonly reason?: number;
      readonly hint: string;
    }
  | ({
      /** A chest flagged locked, and no fitting key carried: nothing was sent (`lockedHint`). */
      readonly ok: false;
      readonly status: "locked";
      readonly gold: 0;
      readonly items: readonly [];
      readonly hint: string;
    } & LockNeeds)
  | {
      readonly ok: false;
      readonly status: "none_stored";
      readonly gold: number;
      readonly items: readonly [];
      readonly window: readonly LootItemData[];
      /** Why nothing was stored (`noneStoredHint`), then any group roll open on a slot. */
      readonly hint: string;
    }
  | {
      /** The server refused to open a window: `SMSG_LOOT_RESPONSE` in its error form. */
      readonly ok: false;
      readonly status: "refused";
      readonly gold: 0;
      readonly items: readonly [];
      /** `LootError` code as the server sent it. */
      readonly reason: number;
      /** The code's name: `too_far`, `didnt_kill`, `locked`, … (`LOOT_ERROR_NAMES`). */
      readonly error: LootErrorName;
      readonly hint: string;
    };

export interface QuestOptions {
  /** How long to wait, in ms. Default 10000; 60000 for `waitForQuestObjective`. */
  timeout?: number;
}

/**
 * An item the character carries or wears, as a cast's item target: its name,
 * its guid, `{ bag, slot }` as `state.bag()` lists it, or a worn slot as
 * `{ bag: 255, slot }` with the `state.inventory` slot (main hand 15, off hand
 * 16), or a row from either.
 */
export type ItemTargetRef = string | { readonly bag: number; readonly slot: number } | { readonly guid: string };

/**
 * What a cast aims at besides a unit, for `castSpell` and `useItem`. Each is
 * sent the way a client sends it, in the cast's target block, and the server
 * judges it.
 */
export interface CastTargetOptions {
  /**
   * An item to cast on (`TARGET_FLAG_ITEM`), for a spell or item that acts
   * on another item. Feed Pet on food:
   * `castSpell(6991, undefined, { targetItem: "Tough Jerky" })`.
   */
  targetItem?: ItemTargetRef;
  /**
   * A point on the ground to cast at (`TARGET_FLAG_DEST_LOCATION`), for a
   * spell or item aimed at the ground: `{ x, y, z }`, or a unit (its guid or
   * name) standing for where it is now.
   * `castSpell(10, undefined, { targetPoint: { x: -8913.2, y: -136.5, z: 81.9 } })`.
   * All three axes are needed: nothing a client observes gives the ground
   * height at an arbitrary x, y; without z, or for a unit out of view, the
   * call answers `{ ok: false, status: "unknown_target", hint }` and sends
   * nothing.
   */
  targetPoint?: GuidOrUnit | { readonly x: number; readonly y: number; readonly z: number };
}

/** Options for `useItem`. */
export interface UseItemOptions extends QuestOptions, CastTargetOptions {
  /**
   * For a glyph: the glyph slot to inscribe it into, 0-5 — the index a
   * client's glyph frame sends with the glyph. Default 0. The server refuses a
   * slot this character's level has not unlocked, or one of the other glyph
   * type, with `SMSG_CAST_FAILED`.
   */
  glyphSlot?: number;
}

/**
 * The outcome of asking a questgiver for a quest.
 *
 * `already_in_log` is a success and not a curiosity: turn-in chains at this
 * commit auto-advance, so the core may have added the follow-up quest to the
 * log during the previous turn-in and an explicit accept would be a no-op. The
 * quest log is the truth, so the helper reads it first and says so.
 */
export type QuestAcceptResult =
  | {
      readonly ok: true;
      readonly status: "accepted" | "already_in_log";
      readonly questId: number;
      readonly quest: QuestLogEntry;
      readonly title: string | undefined;
      /**
       * Where the quest wants you: its objective areas, asked of the server
       * after the accept as a client asks for a quest entering its log
       * (`CMSG_QUEST_POI_QUERY`), the same `pois` `questAreas(questId)`
       * answers. `[]` when the server has none for it. Absent when the answer
       * did not come back in time, and `hint` then says how to ask again.
       */
      readonly areas?: readonly QuestPoi[];
      readonly hint?: string;
    }
  | {
      readonly ok: false;
      readonly status: "not_offered";
      readonly questId: number;
      /** What the NPC did offer, so a caller can say what it saw. */
      readonly offered: readonly QuestOfferRow[];
    }
  | {
      readonly ok: false;
      /**
       * The NPC's questgiver marker, newer than the last quest-log or level
       * change, already says it offers nothing (nothing was sent), or the NPC
       * answered with the turn-in window of a quest already in the log: the
       * one quest it has for this character.
       */
      readonly status: "nothing_on_offer";
      readonly questId: number;
      readonly offered: readonly QuestOfferRow[];
      readonly hint: string;
    }
  | {
      readonly ok: false;
      /**
       * The quest hands over an item on accept and the server could not store
       * it, so the quest was not added — accept again once a bag slot is free.
       */
      readonly status: "inventory_full";
      readonly questId: number;
      /** Raw `InventoryResult` code from `SMSG_INVENTORY_CHANGE_FAILURE`. */
      readonly result: number;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      /**
       * The quest log's 25 slots are taken (`SMSG_QUESTLOG_FULL`), so the
       * quest was not added — accept again once one is abandoned or turned in.
       */
      readonly status: "quest_log_full";
      readonly questId: number;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      /** The cached positions put the questgiver out of reach; nothing was sent. */
      readonly status: "too_far";
      readonly questId: number;
      readonly distance: number;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      /**
       * The server will not give this character the quest
       * (`SMSG_QUESTGIVER_QUEST_INVALID`): `hint` says why.
       */
      readonly status: "refused";
      readonly questId: number;
      /** Raw `QuestFailedReason`. */
      readonly reason: number;
      readonly hint: string;
    };

/**
 * `useItem`'s answer: the module's ack, plus — for an item whose tooltip says
 * it starts a quest — the offer the server made from it. `itemGuid` is what
 * `acceptQuestFrom` takes in place of an NPC guid.
 *
 * For an item whose tooltip names an on-use spell, the server's first word on
 * that cast decides the answer. The cast starting (`SMSG_SPELL_START`, or
 * `SMSG_SPELL_GO` for an instant) is the ack. `cast_failed` is the cast
 * refused before it began (`SMSG_CAST_FAILED`; `not_ready` is the item's
 * cooldown or the global one), and `refused` is the item itself refused
 * (`SMSG_INVENTORY_CHANGE_FAILURE`, e.g. "you are dead"). Silence, or an item
 * whose tooltip has not been observed, is the plain ack. A cast that starts
 * and is interrupted later is told by events, as for `castSpell`. A cast at
 * a door or button (a key aimed at its door) is waited out as `interact`
 * waits a carried key's: the ack with the door's state after it (`open`,
 * `note`, `autoCloseMs`), or `cast_failed` / `refused` with the interrupt or
 * refusal that ended it.
 */
export type UseItemResult =
  | (ActionResponse &
      OpenedFields & {
        readonly questOffer?: { readonly questId: number; readonly title: string; readonly itemGuid: string };
      })
  | {
      readonly ok: false;
      readonly status: "cast_failed";
      readonly spellId: number;
      /** Raw `SpellCastResult` code from `SMSG_CAST_FAILED`. */
      readonly result: number;
      /** The code's name: `not_ready`, `moving`, `caster_dead`, … */
      readonly reason: string | undefined;
      readonly questOffer?: undefined;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "refused";
      /** Raw `InventoryResult` code from `SMSG_INVENTORY_CHANGE_FAILURE`. */
      readonly result: number;
      readonly questOffer?: undefined;
      readonly hint: string;
    }
  /** A `targetPoint` that names no point (no z, a unit out of view): nothing was sent. */
  | CastPointRefusal
  | {
      readonly ok: false;
      /**
       * A quest-start item whose quest the server will not give this
       * character (`SMSG_QUESTGIVER_QUEST_INVALID`): `hint` says why.
       */
      readonly status: "quest_refused";
      readonly questId: number;
      /** Raw `QuestFailedReason`. */
      readonly reason: number;
      readonly questOffer?: undefined;
      readonly hint: string;
    }
  /**
   * An item that opens for loot (a clam, a satchel, a lockbox): what its
   * window gave up, read exactly as `lootCorpse` reads a corpse's.
   */
  | (Extract<LootResult, { status: "looted" | "none_stored" | "empty" }> & {
      readonly questOffer?: undefined;
      readonly hint?: string;
    });

/** `ITEM_SPELLTRIGGER_ON_USE`: the template spell a client's right-click casts. */
const ITEM_SPELLTRIGGER_ON_USE = 0;
/** How long `useItem` waits for the server's first word on the cast, in ms. */
const USE_ITEM_VERDICT_MS = 2000;
/** `SPELL_FAILED_NOT_READY`: the spell (or the item that casts it) is cooling down, or the global cooldown is. */
const SPELL_FAILED_NOT_READY = 67;

/** The on-use spell an item's tooltip names, when the tooltip has been observed and names one. */
function onUseSpellOf(state: StateCache, item: BagSlotItem | undefined): number | undefined {
  if (item?.itemId === undefined) return undefined;
  return state.items.get(item.itemId)?.value?.spells?.find((s) => s.trigger === ITEM_SPELLTRIGGER_ON_USE && s.spellId > 0)?.spellId;
}

/**
 * The hint for a use the server refused before the cast began. A use aimed
 * at an item or a point names it, and says what the refusal means.
 */
function useItemCastFailedHint(
  label: string,
  spellId: number,
  result: number,
  reason: string | undefined,
  aim: CastAim & { targetGuid?: unknown } = {},
): string {
  if (aim.targetItem !== undefined || aim.targetPoint !== undefined) {
    const on = (aim.targetItem === undefined ? "" : ` on ${aim.targetItem.label}`) +
      (aim.targetPoint === undefined ? "" : ` at ${fmtPoint(aim.targetPoint)}`);
    const cause = reason === undefined ? undefined : aimedCause({ ...aim, targetGuid: aim.targetGuid === undefined ? undefined : "" }, reason);
    const meaning = cause === undefined ? undefined : CAST_FAILURE_MEANING[cause];
    return `${label} was not used${on}: the server refused its spell ${spellId} before the cast began ` +
      `(${reason ?? `code ${result}`}${meaning === undefined ? "" : `: ${meaning}`})`;
  }
  if (result === SPELL_FAILED_NOT_READY) {
    return (
      `${label} was not used: the server answered not_ready, so a cooldown is still running: the item's own, ` +
      `or the global cooldown right after another cast (state.cooldowns() has the time left)`
    );
  }
  return `${label} was not used: the server refused its spell ${spellId} before the cast began (${reason ?? `code ${result}`})`;
}

/** A `castSpell` waiting for the server's first word on it (`WrathClient.castVerdict`). */
interface PendingCast {
  readonly spellId: number;
  readonly targetGuid: string | undefined;
  /** The item it was aimed at (`targetItem`), with the words a hint names it by. */
  readonly targetItem?: { readonly guid: string; readonly label: string };
  /** The point it was aimed at (`targetPoint`). */
  readonly targetPoint?: MovePoint;
  /** The stream position before the dispatch: a refusal can land before the ack. */
  readonly sinceSeq: number | undefined;
  /** When it was dispatched (epoch ms): a move sent after this is one the cast was standing through. */
  readonly sentAt: number;
  /** The caller's `origin` at the dispatch: the verdict arrives on the event stream, outside the caller's context. */
  readonly origin: number | undefined;
  /** When the watch lapses (epoch ms); a cast that starts pushes it out by its cast time. */
  expiresAt: number;
  /** `SMSG_SPELL_GO` has come: only an effect that failed as it landed is still to be heard (`CAST_LANDED_MS`). */
  landed?: boolean;
}

/**
 * How long a `castSpell` is watched for a refusal, in ms, past the dispatch or
 * past its cast time once it starts. The refusal lands in the dispatch's own
 * world tick (the 2026-10-20 party runs: every `SMSG_CAST_FAILED` in the same
 * millisecond as its `cast_spell`), so this only bounds a stale match.
 */
const CAST_VERDICT_MS = 3000;

/**
 * How long an `interrupted` cast waits to see whether the character died, in
 * ms. The core interrupts every cast inside the death itself, sending the
 * failure before the values update that sets health 0 goes out at the end of
 * the tick, so at the failure the cache still reads alive.
 */
const CAST_DEATH_WINDOW_MS = 300;

/** How long `questAreas` answers again from the server's last answer, in ms, rather than asking again. */
const QUEST_POI_FRESH_MS = 1_000;

/**
 * `CMSG_QUEST_POI_QUERY`s sent in any one second, at most: well under the 25
 * the pinned core's AntiDOS allows before it kicks the session
 * (`antidos_opcode_policies`: opcode 483, policy 1 Kick, 25 a second).
 */
const QUEST_POI_PER_SECOND = 10;

/** The constant bytes round the BattlemasterList id in an arena's status packet, which the port and leave opcodes give back. */
const ARENA_TYPE_MARK = 0x0e;
const ARENA_STATUS_TAIL = 0x1f90;

/** `MAX_AUCTIONS_PER_PAGE`: the rows of one search page, and the most the server leaves unsorted. */
const AUCTION_PAGE_ROWS = 50;
/**
 * `AuctionSortOrder` and the "reversed" byte that sorts it smallest first:
 * the core's comparisons (`SearchableAuctionEntry::CompareAuctionEntry`)
 * run one way for some columns and the other for the rest.
 */
const AUCTION_SORT_COLUMNS: Readonly<Record<AuctionSort, { column: number; ascendingFlag: 0 | 1 }>> = {
  buyout: { column: 10, ascendingFlag: 1 },
  bid: { column: 8, ascendingFlag: 0 },
  name: { column: 5, ascendingFlag: 0 },
  level: { column: 0, ascendingFlag: 0 },
  quality: { column: 1, ascendingFlag: 1 },
  timeLeft: { column: 3, ascendingFlag: 1 },
  count: { column: 9, ascendingFlag: 1 },
  seller: { column: 7, ascendingFlag: 0 },
};

/** Two listed auctions in ascending order of a sort word, by the values the server's own sort reads. */
function compareAuctions(sort: AuctionSort, a: AuctionRow, b: AuctionRow): number {
  const text = (x: string | undefined, y: string | undefined): number => ((x ?? "") < (y ?? "") ? -1 : (x ?? "") > (y ?? "") ? 1 : 0);
  switch (sort) {
    case "buyout":
      return (a.buyout ?? 0) - (b.buyout ?? 0);
    case "bid":
      return (a.bid ?? a.minBid) - (b.bid ?? b.minBid);
    case "name":
      return text(a.name?.toLowerCase(), b.name?.toLowerCase());
    case "level":
      return (a.requiredLevel ?? 0) - (b.requiredLevel ?? 0);
    case "quality":
      return (a.quality ?? 0) - (b.quality ?? 0);
    case "timeLeft":
      return a.minutesLeft - b.minutesLeft;
    case "count":
      return a.count - b.count;
    case "seller":
      return text(a.sellerName, b.sellerName);
  }
}

/** `MAX_MONEY_AMOUNT`: the most copper a character, and so a price, can hold. */
const MAX_COPPER = 0x7fffffff - 1;
const isCopper = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_COPPER;

/** How long `createSession` waits for the login's own position after the module's answer, in ms. */
const SESSION_POSITION_WAIT_MS = 3_000;

/** Two packets this close (ms, the server's clock) came of one server tick. */
const SAME_TICK_MS = 50;

const FISH_NOT_HOOKED_HINT =
  "no fish was on the line yet, and using the bobber early ended the cast; wait for its state.units() row to read hooked: true, then interact with it";
const FISH_ESCAPED_HINT =
  "a fish bit and got away: the bobber (goType fishingnode) read hooked: true for a few seconds and was not used in that time";

/** Timer slack past `settlesAt` for a death the window's own watch saw (`settledByDeath`). */
const CAST_DEATH_SLACK_MS = 50;

/**
 * How long a completed transfer waits for the WB_AREA that names the new map,
 * in ms. The module sends it on its next tick after `SMSG_NEW_WORLD`; this
 * only bounds a module that does not.
 */
const TRANSFER_MAP_NAME_MS = 1_000;

/**
 * What a cast failure means, in a few words, for the reasons runs hit. A
 * reason not listed is named and nothing more is said.
 */
const CAST_FAILURE_MEANING: Readonly<Record<string, string>> = {
  line_of_sight: "something blocks the line of sight to the target; move to where it is in view",
  out_of_range: "the target is out of this spell's range",
  unit_not_infront: "the target is not in front of you; sdk.face({ x: target.x, y: target.y }) turns you to it",
  not_infront: "you are not facing the target",
  caster_dead: "you are dead",
  // An interrupt names no cause on the wire. `castVerdict` says more for a
  // `castSpell` it watched (`INTERRUPT_NO_CAUSE` when it saw none).
  interrupted: "the cast was interrupted",
  no_power: "not enough mana, rage or energy",
  moving: "you were moving, and a cast with a cast time needs you standing still",
  // What `castVerdict` can tell an interrupt came from, beside a move and
  // a death: the keys are its own, not the core's.
  interrupted_by_loot: "your own loot interrupted it: the server ends a cast in progress to open a loot window",
  interrupted_by_cancel: "your own cancelCast ended it",
  interrupted_stunned: "you were stunned during it",
  interrupted_target_gone: "its target is no longer in view, and the server ends a cast whose target is gone",
  not_ready: "its cooldown, or the global cooldown, is still running",
  spell_in_progress: "another cast was still in progress",
  bad_targets:
    "this spell cannot take that target: commonly it is dead, it is a friend and the spell hits only enemies " +
    "(or an enemy, and the spell is a friendly one), or there is none and the spell needs one",
  no_target: "you gave no target and have none selected, and this spell needs one; pass one",
  bad_implicit_targets: "it has no valid target; pass one",
  targets_dead: "the target is dead",
  target_not_dead: "the target is not dead",
  target_friendly: "the target is friendly",
  target_enemy: "the target is hostile",
  too_close: "the target is too close",
  not_behind: "you must be behind the target",
  unit_not_behind: "you must be behind the target",
  silenced: "you are silenced",
  stunned: "you are stunned",
  pacified: "you are pacified",
  not_known: "you do not know this spell",
  no_combo_points: "it needs combo points on the target",
  reagents: "a reagent it needs is missing",
  totem_category: "a tool it needs is not in your bags",
  totems: "a tool it needs is not in your bags",
  try_again: "the attempt failed, as it can at a low skill; cast it again",
  target_unskinnable:
    "it cannot be skinned as it is: loot it empty first (its state.units() row then reads skinnable: true); one already skinned, " +
    "or of a kind with no hide, never does",
  target_not_looted: "it still holds loot; loot it empty first",
  not_here: "it cannot be done here",
  too_shallow: "the water where the line landed is too shallow; turn or move so that deeper water is 10-20y ahead",
  item_already_enchanted: "that item already has an enchantment this one cannot replace",
  nothing_to_dispel: "the target has nothing it can dispel",
  equipped_item_class_mainhand: "it needs a fitting weapon in the main hand, and a broken one (durability 0) does not count",
  equipped_item_class_offhand: "it needs a fitting weapon in the off hand, and a broken one (durability 0) does not count",
  // What the client's own error line says for the rest the runs hit, or
  // could: the 2026-10-21 party read "the server refused it" for 132
  // Revenges that wanted a dodge, block or parry first. The stance a spell
  // needs is its Spell.dbc Stances mask, which nothing serves, so
  // only_shapeshift says no more than that the form is wrong.
  // caster_aurastate is the core's one answer for four checks
  // (`Spell::CheckCast`: an aura state or an aura the caster must have, and
  // one of each it must not), and which of them a spell makes is Spell.dbc
  // knowledge nothing serves: a paladin read a warrior's example (a dodge,
  // parry or block) about 170 times for casts an effect on it ruled out. So
  // it names both sides and where the caster's own auras are read.
  caster_aurastate:
    "you are not in the state it needs: an effect it requires on you is missing, or one you carry rules it out " +
    "(yours: state.aurasOf(state.self.guid))",
  // target_aurastate is the same four checks on the target, and a health
  // threshold (an execute) is one of its aura states: a priest read "low
  // enough health" for a Power Word: Shield the target's Weakened Soul ruled
  // out.
  target_aurastate:
    "the target is not in the state it needs: an effect it requires on the target is missing (or its health is not low " +
    "enough), or one the target carries rules it out (its auras: state.aurasOf(its guid))",
  only_shapeshift: "needs a different stance or form",
  not_shapeshift: "it cannot be cast in your current stance or form",
  no_items_while_shapeshifted: "items cannot be used in your current form",
  equipped_item_class: "it needs a fitting item equipped (a weapon type, or a shield), and a broken one (durability 0) does not count",
  equipped_item: "it needs a particular item equipped",
  affecting_combat: "it cannot be cast while you are in combat",
  not_standing: "you must be standing (you are sitting)",
  only_stealthed: "it needs you to be stealthed",
  only_outdoors: "it can only be cast outdoors",
  only_indoors: "it can only be cast indoors",
  only_abovewater: "it cannot be cast while you are in water",
  aura_bounced: "a more powerful spell is already active on the target",
  incorrect_area: "it cannot be cast in this area",
  not_mounted: "you are mounted",
  only_mounted: "you must be mounted",
  fleeing: "you are fleeing (feared) and cannot act",
  confused: "you are confused",
  charmed: "you are charmed",
  immune: "the target is immune to it",
  item_not_ready: "the item's cooldown is still running",
  too_many_of_item: "you already carry as many of the item it makes as you may",
  requires_spell_focus: "it needs a particular object nearby (a forge, an anvil, a campfire, …)",
  not_here_fishing: "the line did not land in water; turn or move so that open water is 10-20y ahead",
  target_not_in_party: "the target is not in your party",
  level_requirement: "your level is too low for it",
  no_pet: "you have no pet",
  // A cast aimed at an item (`targetItem`) or a point (`targetPoint`). The
  // keys past the core's names are the causes `aimedCause` reads those as.
  item_gone: "the item it was aimed at is no longer there",
  item_not_found: "it needs an item to act on (targetItem)",
  wrong_pet_food: "your pet does not eat that food",
  food_lowlevel: "that food is too low level for your pet",
  cant_be_disenchanted: "that item cannot be disenchanted",
  cant_be_prospected: "that item cannot be prospected",
  cant_be_milled: "that item cannot be milled",
  need_more_items: "it needs a bigger stack of that item (prospecting and milling take five)",
  low_castlevel: "your profession skill is too low for that target",
  bad_item_target: "this spell cannot take that item",
  item_not_fit: "that item is not a kind this spell can be used on",
  bad_point: "this spell cannot be aimed at that point",
  point_out_of_range: "the point is out of this spell's range",
  point_too_close: "the point is too close",
  point_line_of_sight: "something blocks the line of sight to the point",
};

/**
 * The equipment slot a weapon-slot refusal names (`Spell::CheckItems`: no
 * weapon there, or a broken one, `Item::IsBroken`), and the words for it.
 */
const CAST_FAILURE_WEAPON_SLOT: Readonly<Record<string, { slot: number; words: string }>> = {
  equipped_item_class_mainhand: { slot: 15, words: "main hand" },
  equipped_item_class_offhand: { slot: 16, words: "off hand" },
};

/**
 * The harness hint for a cast the server refused or interrupted: the spell
 * and its target by name where the cache has them, so a failure raised in a
 * background routine says which cast it was.
 */
function castFailedHint(
  state: StateCache,
  cast: PendingCast,
  reason: string,
  cause: string = reason,
  casting?: string,
  /** The meaning in words of its own, for a cause no table row can hold (`sameInstantHit`, a cooldown's time left). */
  said?: string,
  /** What the refusal named beside its code (`CastFailedData`). */
  named: Partial<CastFailedData> = {},
): string {
  cause = aimedCause(cast, cause);
  if (cause === "bad_targets") cause = badTargetsCause(state, cast);
  const spell = state.bookSpell(cast.spellId)?.name;
  const label = spell === undefined ? `spell ${cast.spellId}` : `${spell} (${cast.spellId})`;
  let on = "";
  if (cast.targetGuid !== undefined) {
    const key = guidKey(cast.targetGuid);
    const name = state.nearby.get(key)?.name?.value ?? state.nameOf(key);
    on = ` on ${name ?? cast.targetGuid}`;
  }
  if (cast.targetItem !== undefined) on += ` on ${cast.targetItem.label}`;
  if (cast.targetPoint !== undefined) on += ` at ${fmtPoint(cast.targetPoint)}`;
  // Our own cast still running says more than the refusal's own words:
  // the 2026-10-21 mage's routine sent a cast 11 ms after the last one and
  // read not_ready as a cooldown.
  if (cause === "not_here" && FISHING_SPELLS.has(cast.spellId)) cause = "not_here_fishing";
  const meaning =
    said ??
    craftRefusal(state, cast, reason, named) ??
    (casting !== undefined && cause === "not_ready"
      ? `you are still casting ${casting}; ${CAST_FAILURE_MEANING.not_ready}`
      : CAST_FAILURE_MEANING[cause]);
  // A weapon-slot refusal with the slot's own item observed broken says
  // which item: the durability fields are what the client's tooltip reads.
  const weapon = CAST_FAILURE_WEAPON_SLOT[reason];
  const worn = weapon === undefined ? undefined : state.inventory.find((i) => i.slot === weapon.slot);
  const broken =
    weapon !== undefined && worn?.durability !== undefined && worn.durability.current <= 0
      ? `; your ${weapon.words} ${worn.name ?? `item ${worn.itemId ?? "?"}`} is broken (0/${worn.durability.max} durability)`
      : "";
  // The reason itself is the tally line's status (`castSpell <reason>: …`), so
  // the hint says what it means and names nothing twice.
  return `${label}${on}: ${meaning ?? "the server refused it"}${broken}`;
}

/** How many item names `state.spell()` reads may have asked for and not heard: under the rate limiter's burst with room for play. */
const ITEM_ASKS_OPEN = 12;

/** After this long an unanswered item query may be sent again. */
const ITEM_ASK_AGAIN_MS = 10_000;

/** Fishing, every rank. */
const FISHING_SPELLS: ReadonlySet<number> = new Set([7620, 7731, 7732, 18248, 33095, 51294]);

/**
 * A crafting or gathering refusal with the thing it names, or undefined when
 * it names none: the reagent short, the tool, the object to stand by (and the
 * nearest one in view), the skill a node asks against your own.
 */
function craftRefusal(state: StateCache, cast: PendingCast, reason: string, named: Partial<CastFailedData>): string | undefined {
  const itemName = (id: number): string => state.items.get(id)?.value.name ?? `item ${id}`;
  if (reason === "reagents") {
    const short = state.bookSpell(cast.spellId)?.recipe?.reagents?.filter((r) => r.have < r.count) ?? [];
    if (short.length > 0) return `you are short of ${short.map((r) => `${r.name ?? `item ${r.itemId}`} (needs ${r.count}, you carry ${r.have})`).join(" and ")}`;
    return named.missingItem === undefined ? undefined : `you are short of ${itemName(named.missingItem)}`;
  }
  if (reason === "totem_category" || reason === "totems") {
    const tools = [...(named.toolItems ?? []).map(itemName), ...(named.toolCategories ?? []).map(toolCategoryName)];
    return tools.length === 0 ? undefined : `it needs a tool you do not carry: ${tools.join(" or ")}`;
  }
  if (reason === "requires_spell_focus" && named.spellFocus !== undefined) {
    const near = nearestFocus(state, named.spellFocus);
    const seen =
      near === undefined
        ? "none is in view"
        : `the nearest in view, ${near.name}, is ${Math.round(near.distance)}y away and you must be within ${near.reach}y of it`;
    return `it must be cast beside a particular object (${state.spellFocusName(named.spellFocus)}); ${seen}`;
  }
  if (reason === "low_castlevel" || reason === "bad_targets") {
    const key = cast.targetGuid === undefined ? undefined : guidKey(cast.targetGuid);
    const node = key === undefined ? undefined : state.units({ type: "gameObject" }).find((u) => u.guid === key);
    const needs = node?.requiresSkill;
    if (needs === undefined) return undefined;
    return gatherNeeds(state, needs);
  }
  return undefined;
}

/** What a node's lock asks against what you have. */
function gatherNeeds(state: StateCache, needs: RequiredSkill): string {
  const name = needs.name ?? `skill ${needs.skillId}`;
  const own = state.skill(needs.skillId);
  if (own === undefined) return `it takes ${name}, which you have not learned`;
  return own.value < needs.value ? `it takes ${name} ${needs.value} and yours is ${own.value}` : `it takes ${name}, and this spell is not that`;
}

/** The nearest object in view that is spell focus `id`. */
function nearestFocus(state: StateCache, id: number): { name: string; distance: number; reach: number } | undefined {
  for (const u of state.units({ type: "gameObject" })) {
    const focus = u.entry === undefined ? undefined : state.gameObjects.get(u.entry)?.value.focus;
    if (focus?.id === id && u.distance !== undefined) return { name: u.name ?? "one", distance: u.distance, reach: focus.reach };
  }
  return undefined;
}

/**
 * What a refusal means for a cast aimed at an item or a point and at no
 * unit: the core answers a target item that does not fit the spell
 * `equipped_item_class` (`Spell::CheckItems`, `IsFitToSpellRequirements`),
 * and its range and sight checks measure to the point.
 */
function aimedCause(cast: Pick<PendingCast, "targetGuid" | "targetItem" | "targetPoint">, cause: string): string {
  if (cast.targetGuid !== undefined) return cause;
  if (cast.targetItem !== undefined) {
    if (cause === "bad_targets") return "bad_item_target";
    if (cause === "equipped_item_class") return "item_not_fit";
  }
  if (cast.targetPoint !== undefined) {
    if (cause === "bad_targets") return "bad_point";
    if (cause === "out_of_range" || cause === "too_close" || cause === "line_of_sight") return `point_${cause}`;
  }
  return cause;
}

/** A ground target as a hint names it: "(x, y, z)" to a tenth of a yard. */
function fmtPoint(p: MovePoint): string {
  return `(${fmtXY(p)}, ${p.z.toFixed(1)})`;
}

/**
 * Our own cast in progress at `now` (`state.self.casting`), named with its
 * time left, e.g. "Frostbolt (7322), 0.6s left"; undefined when none is.
 */
function castInProgress(state: StateCache, now: number): string | undefined {
  const c = state.self.casting?.value;
  if (c === undefined || c.endsAt <= now) return undefined;
  const label = c.name === undefined ? `spell ${c.spellId}` : `${c.name} (${c.spellId})`;
  return `${label}, ${((c.endsAt - now) / 1000).toFixed(1)}s left`;
}

/**
 * The longest the global cooldown runs after a cast, in ms: a cast of our
 * own more recent than this is named beside a `not_ready`.
 */
const GLOBAL_COOLDOWN_MAX_MS = 1500;

/** A span as a hint says it: "0.4s", "42s", "about 3 min". */
function fmtSpan(ms: number): string {
  if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  if (ms < 90_000) return `${Math.round(ms / 1000)}s`;
  return `about ${Math.round(ms / 60_000)} min`;
}

/**
 * What a `not_ready` can say past its meaning, from what this client has
 * seen: the time left on the spell's cooldown or the global one
 * (`state.cooldowns()`), else when the spell last went off and, inside the
 * global cooldown's reach, which other cast of ours just did. The second is
 * for a cooldown with no time to give: one that starts when its effect ends,
 * or that an older module served no facts for. Undefined when neither was seen.
 */
function notReadyDetail(
  state: StateCache,
  spellId: number,
  now: number,
  lastGo: number | undefined,
  lastAny: { readonly spellId: number; readonly ts: number } | undefined,
): string | undefined {
  const running = state.cooldowns(now).find((c) => c.spellId === spellId);
  if (running?.readyAt !== undefined && Number.isFinite(running.readyAt)) {
    return `${running.gcd === true ? "the global" : "its"} cooldown has ${fmtSpan(running.readyAt - now)} left (state.cooldowns())`;
  }
  const seen: string[] = [];
  if (lastGo !== undefined && lastGo <= now) seen.push(`it last went off ${fmtSpan(now - lastGo)} ago`);
  if (lastAny !== undefined && lastAny.spellId !== spellId && lastAny.ts <= now && now - lastAny.ts <= GLOBAL_COOLDOWN_MAX_MS) {
    seen.push(`${state.bookSpell(lastAny.spellId)?.name ?? `spell ${lastAny.spellId}`} went off ${fmtSpan(now - lastAny.ts)} ago`);
  }
  return seen.length === 0 ? undefined : `${CAST_FAILURE_MEANING.not_ready} (${seen.join("; ")})`;
}

/**
 * An interrupted `castSpell` with nothing seen beside it: the server's
 * silence said as that, with what was looked for and not found.
 */
const INTERRUPT_NO_CAUSE =
  "the cast was interrupted, and the server names no cause: no move, loot or cancel of yours, no stun and no hit " +
  "on you came with it";

/**
 * How close in time (ms, by the module's stamps) a hit on us must precede an
 * interrupt to be named beside it. The core interrupts inside the hit's own
 * handling, so the two leave in one world tick, the hit first.
 */
const INTERRUPT_HIT_WINDOW_MS = 20;
/** How many buffered events back `sameInstantHit` looks; a tick's burst is far shorter. */
const INTERRUPT_HIT_LOOKBACK = 64;

/**
 * What landed on us in the instant before `failure`: another unit's melee
 * swing, a spell's damage, or a spell that hit us with none (a kick, a stun).
 * Said as what was seen beside the interrupt, never as its cause: which
 * casts a hit ends is Spell.dbc knowledge nothing serves. Undefined when
 * nothing did, or our own guid is not known yet.
 */
function sameInstantHit(state: StateCache, recent: readonly StreamEvent[], failure: StreamEvent): string | undefined {
  const self = state.self.guid;
  if (self === undefined) return undefined;
  const unit = (guid: string): string => {
    const key = guidKey(guid);
    return state.nearby.get(key)?.name?.value ?? state.nameOf(key) ?? `unit ${key}`;
  };
  for (let i = recent.length - 1; i >= 0; i--) {
    const e = recent[i]!;
    if (e.seq >= failure.seq || isDecodeError(e.data)) continue;
    if (e.ts < failure.ts - INTERRUPT_HIT_WINDOW_MS) break;
    if (isEvent(e, "SMSG_ATTACKERSTATEUPDATE")) {
      const d = e.data as AttackerStateUpdateData;
      if (guidKey(d.victimGuid) === self && guidKey(d.attackerGuid) !== self && !d.miss) return `${unit(d.attackerGuid)}'s melee hit`;
    } else if (isEvent(e, "SMSG_SPELLNONMELEEDAMAGELOG")) {
      const d = e.data as SpellNonMeleeDamageLogData;
      if (guidKey(d.targetGuid) === self && guidKey(d.casterGuid) !== self) return `${unit(d.casterGuid)}'s ${d.name ?? `spell ${d.spellId}`}`;
    } else if (isEvent(e, "SMSG_SPELL_GO")) {
      const d = e.data as SpellGoData;
      if (guidKey(d.casterGuid) !== self && d.hitGuids.some((g) => guidKey(g) === self)) return `${unit(d.casterGuid)}'s spell ${d.spellId}`;
    }
  }
  return undefined;
}

/**
 * Which `bad_targets` case the cache can tell apart: a target observed dead
 * (a body, or a player's ghost), or no target at all. The spell's own side
 * (friendly or hostile only) is Spell.dbc knowledge nothing serves, so any
 * other case keeps the list of common ones.
 */
function badTargetsCause(state: StateCache, cast: PendingCast): string {
  const guid = cast.targetGuid === undefined ? state.self.targetGuid?.value : guidKey(cast.targetGuid);
  if (guid === undefined || guid === "0") return "no_target";
  const unit = state.nearby.get(guid);
  const health = unit?.fields.get("health")?.value;
  const ghost = ((unit?.fields.get("playerFlags")?.value ?? 0) & PLAYER_FLAGS_GHOST) !== 0;
  return health === 0 || ghost ? "targets_dead" : "bad_targets";
}

/** The quest an item's tooltip says it starts, when the tooltip has been observed and says so. */
function questStartedBy(state: StateCache, item: BagSlotItem | undefined): number | undefined {
  if (item?.itemId === undefined) return undefined;
  const startQuest = state.items.get(item.itemId)?.value?.startQuest;
  return startQuest === undefined || startQuest === 0 ? undefined : startQuest;
}

/**
 * One quest a questgiver offers. A list row carries the `icon` and `level`
 * the list packet names. A quest offered on its own (the NPC answered the
 * hello with that quest's window rather than a list) has no list row: its
 * `level` is the cached quest template's when one was observed and
 * `undefined` otherwise, and its `icon` is 2 for a details window and
 * `undefined` for a quest offered straight to its completion window.
 */
export interface QuestOfferRow {
  readonly questId: number;
  readonly title: string;
  readonly icon: number | undefined;
  readonly level: number | undefined;
  readonly repeatable?: boolean | undefined;
}

/**
 * `questsAvailableFrom`'s answer. `nothing_on_offer` is the marker pre-check
 * (a marker newer than the last quest-log or level change; nothing sent) or
 * the NPC answering with the turn-in window of a quest already in the log;
 * `too_far` is the range pre-check, nothing sent.
 */
export type QuestsAvailableResult =
  | { readonly ok: true; readonly quests: readonly QuestOfferRow[] }
  | { readonly ok: false; readonly status: "nothing_on_offer"; readonly quests: readonly QuestOfferRow[]; readonly hint: string }
  | {
      readonly ok: false;
      readonly status: "too_far";
      readonly quests: readonly QuestOfferRow[];
      readonly distance: number;
      readonly hint: string;
    };

/** What `questOffer` learned: the offer, or what made it nothing (a marker, or a turn-in window), or the distance. */
type QuestOfferOutcome =
  | { readonly quests: readonly QuestOfferRow[] }
  | { readonly nothing: QuestGiverMarker | undefined; readonly hint: string }
  | { readonly tooFar: number; readonly hint: string };

/**
 * The windows a questgiver with exactly one quest in its menu answers the
 * hello with instead of a list (`Player::SendPreparedQuest`, single-element
 * case, reached for an NPC without the gossip flag): the quest's details,
 * or — for a quest in the log that it ends, or one that completes on the
 * spot — its request-items or offer-reward window.
 */
const SINGLE_OFFER_OPCODES: ReadonlySet<string> = new Set([
  "SMSG_QUESTGIVER_QUEST_DETAILS",
  "SMSG_QUESTGIVER_REQUEST_ITEMS",
  "SMSG_QUESTGIVER_OFFER_REWARD",
]);

/**
 * How long `acceptQuestFrom` lets the quest log catch up with a quest the
 * NPC's own details window just took (`questTakenByItsOwnOffer`). The field
 * rides the map's next object flush, measured live at 8–13 ms after the
 * window; the bound leaves room for a loaded server.
 */
const QUEST_LOG_CATCH_UP_MS = 1000;

/**
 * How long a successful `acceptQuestFrom` waits for the quest's objective
 * areas (`withQuestAreas`). The server answers the query from the session's
 * own packet handler; the bound keeps a slow answer from holding the accept.
 */
const ACCEPT_AREAS_MS = 1000;

/** An accepted quest whose objective areas did not come back in time: how to ask again. */
const acceptAreasHint = (questId: number): string =>
  `its objective areas did not come back in time; questAreas(${questId}) asks for them again`;

/**
 * `QuestFailedReason` (QuestDef.h) as the reason a quest cannot be taken, in
 * our own words; the client's own line for each is its GlobalStrings text.
 */
const QUEST_INVALID_TEXT: Record<number, string> = {
  0: "you do not meet its requirements (an earlier quest in its chain, your class, a reputation or skill, or a level cap)",
  1: "your level is too low for it",
  6: "your race cannot take it",
  7: "you have already completed it",
  12: "you can be on only one timed quest at a time",
  13: "it is already in your quest log",
  16: "it needs an expansion this account does not have",
  18: "it is already in your quest log",
  21: "you do not have the items it requires",
  23: "you do not have the money it requires",
  26: "you have done the most daily quests allowed today",
  27: "this account has reached its play-time limit",
  29: "you have already completed this daily quest today",
};

/** The hint for an `SMSG_QUESTGIVER_QUEST_INVALID`: what the server refused and why. */
function questInvalidHint(questId: number, reason: number): string {
  const named = QUEST_INVALID_TEXT[reason];
  return `the server will not give you quest ${questId}: ${named ?? "it gave no reason the SDK names"} (QuestFailedReason ${reason})`;
}

/**
 * Waiting on a quest-start item's offer: the details for that quest, or the
 * refusal, which does not name the quest, so any one after `sinceSeq` is it.
 */
function questOfferOrRefusal(e: StreamEvent, questId: number, sinceSeq: number | undefined): boolean {
  if ((sinceSeq !== undefined && e.seq <= sinceSeq) || isDecodeError(e.data)) return false;
  if (isEvent(e, "SMSG_QUESTGIVER_QUEST_INVALID")) return true;
  return isEvent(e, "SMSG_QUESTGIVER_QUEST_DETAILS") && (e.data as QuestGiverQuestDetailsData).questId === questId;
}

/**
 * A portal refused in words (`SMSG_AREA_TRIGGER_MESSAGE`): a dungeon's level
 * gate, a closed instance, a raid without a raid group. The walk that crossed
 * the trigger still ends where it ended.
 */
function areaTriggerRefusalHint(texts: readonly string[]): string {
  return `the server refused the portal: "${texts.join(" ")}". No transfer follows; you are where the walk ended.`;
}

/** `acceptQuestFrom`'s hint when the server answers `SMSG_QUESTLOG_FULL`. */
const QUEST_LOG_FULL_HINT =
  "the quest log is full (it holds 25 quests) — abandon one (questAbandon) or turn one in, then accept again";

/** The questgiver markers that say "nothing to offer" before a quest list is even asked for. */
const OFFERS_NOTHING: ReadonlySet<QuestGiverStatusName> = new Set([
  "none",
  "unavailable",
  "incomplete",
  "reward_rep",
  "low_level_reward_rep",
  "reward2",
  "reward",
]);

/**
 * One item on a reward window's choice list: the wire's `itemId` and `count`,
 * joined to the item's tooltip when the client cache holds it (`item`, the
 * same `ItemInfo` as `state.items`; the module queries every reward item it
 * sees, so it is `undefined` only when that answer has not arrived yet).
 */
export interface QuestRewardChoice {
  readonly index: number;
  readonly itemId: number;
  readonly count: number;
  readonly name: string | undefined;
  readonly quality: number | undefined;
  readonly item: ItemInfo | undefined;
}

/**
 * The outcome of a turn-in. `not_complete` is the questgiver refusing while
 * the quest log agrees the objectives are unfinished; `wrong_questgiver` is
 * the refusal when the log says complete — another NPC ends this quest;
 * `not_ready` (the NPC's marker) and `too_far` (the distance) are local
 * pre-checks, nothing was sent; `inventory_full` is the server refusing to
 * hand over the reward — the quest is still in the log and can be turned in
 * again once a bag slot is free; `choose_reward` is the reward window offering
 * a choice of items when no `rewardIndex` was passed — nothing was chosen, and
 * the quest is still in the log.
 */
export type QuestTurnInResult =
  | {
      readonly ok: true;
      readonly status: "complete";
      readonly questId: number;
      readonly xp: number;
      readonly money: number;
    }
  | {
      readonly ok: false;
      readonly status: "choose_reward";
      readonly questId: number;
      /** The window's choice rewards; `index` is the `rewardIndex` that takes each one. */
      readonly choices: readonly QuestRewardChoice[];
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "not_complete";
      readonly questId: number;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "wrong_questgiver";
      readonly questId: number;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      /**
       * The NPC's questgiver marker, newer than the last change to the quest
       * log or our level, already says nothing it ends is ready to turn in;
       * nothing was sent.
       */
      readonly status: "not_ready";
      readonly questId: number;
      /** That marker, as `state.units()` names it: `none` or `incomplete`. */
      readonly marker: QuestGiverStatusName;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "too_far";
      readonly questId: number;
      readonly distance: number;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "inventory_full";
      readonly questId: number;
      /** Raw `InventoryResult` code from `SMSG_INVENTORY_CHANGE_FAILURE`. */
      readonly result: number;
      readonly hint: string;
    };

// ------------------------------------------------------------------ trainers

/**
 * `SMSG_TRAINER_LIST.state`, as `Trainer::SpellState` in the pinned core.
 *
 * The single place the numbers are interpreted, deliberately: the module
 * serves the server's byte verbatim, so if that enum is ever read differently
 * a correction is this one object.
 */
export const TRAINER_SPELL_STATE = {
  /** Green in a client's trainer window: the server will teach it now. */
  learnable: 0,
  /** Red: level, skill, prerequisite or class blocks it. */
  unavailable: 1,
  /** Gray: already known. */
  known: 2,
} as const;

/**
 * `SMSG_TRAINER_BUY_FAILED.reason`, as `Trainer::FailReason` in the pinned
 * core, rendered the way `CHAR_RESPONSE_HINTS` renders char-create codes: the
 * numeric reason is the server's word and always reported; this is the
 * client-visible sentence for it. An unknown reason renders without one.
 */
const TRAINER_BUY_FAIL_HINTS: Record<number, string> = {
  0: "the trainer will not teach it — wrong class or trainer, or a prerequisite is missing",
  1: "not enough money",
  2: "not enough skill (or level, or a missing prerequisite)",
};

/**
 * `SMSG_ACTIVATETAXIREPLY.reply` — `ActivateTaxiReply` in the pinned core —
 * rendered the way `TRAINER_BUY_FAIL_HINTS` renders trainer refusals: the
 * number is the server's word and is always reported; this is the
 * client-visible sentence and the recovery that follows from it. The
 * accepted case (0) needs no hint. An unknown code renders without one.
 */
const TAXI_REPLY_HINTS: Record<number, string> = {
  1: "the server refused the flight without a reason (ERR_TAXIUNSPECIFIEDSERVERERROR); ask again",
  // At the pinned core this code is sent only for a source node the server
  // does not know; two known nodes with no direct path get no reply at all
  // (activateTaxi's `unanswered`).
  2: "the server does not know the node this flight would start from (ERR_TAXINOSUCHPATH); reopen the window with showTaxiNodes(guid) and retry",
  3: "not enough money for the fare (ERR_TAXINOTENOUGHMONEY); state.money is what you have",
  4: "too far from the flight master, or it is not a flight master (ERR_TAXITOOFARAWAY); moveTo the NPC first, then reopen the window with showTaxiNodes(guid)",
  5: "no flight master is in interaction range (ERR_TAXINOVENDORNEARBY); moveTo the NPC and retry",
  6: "this character has not visited that node (ERR_TAXINOTVISITED) — a flight master only sells routes between nodes you have discovered on foot; the destination must be in state.lastTaxiNodes(guid).known",
  7: "you are busy (ERR_TAXIPLAYERBUSY): in combat, casting, or trading; wait and retry",
  8: "you are already mounted (ERR_TAXIPLAYERALREADYMOUNTED); dismount() first",
  9: "you are shapeshifted (ERR_TAXIPLAYERSHAPESHIFTED); cancel the form first",
  10: "you are moving (ERR_TAXIPLAYERMOVING); stop(), stand still a moment, retry",
  11: "the destination is the node you are standing at (ERR_TAXISAMENODE); pick another",
  12: "you are not standing (ERR_TAXINOTSTANDING); stand up and retry",
};

/**
 * `SMSG_SELL_ITEM.result` — `enum SellResult` in the pinned core's `Item.h`,
 * by code. The core sends that packet only to refuse a sale: a sale it accepts
 * is answered by update fields alone (the item leaves the bag, `state.money`
 * rises), so 0 never arrives and has no name here.
 */
const SELL_RESULT_NAMES: Record<number, string> = {
  1: "SELL_ERR_CANT_FIND_ITEM",
  2: "SELL_ERR_CANT_SELL_ITEM",
  3: "SELL_ERR_CANT_FIND_VENDOR",
  4: "SELL_ERR_YOU_DONT_OWN_THAT_ITEM",
  5: "SELL_ERR_UNK",
  6: "SELL_ERR_ONLY_EMPTY_BAG",
  7: "SELL_ERR_CANT_SELL_TO_THIS_MERCHANT",
  8: "SELL_ERR_MUST_REPAIR_ITEM_DURABILITY_TO_USE",
  9: "SELL_INTERNAL_BAG_ERROR",
};

/**
 * The refusals `HandleSellItemOpcode` actually sends at the pinned core, as
 * the sentence and the recovery that follows from it — rendered the way
 * `TAXI_REPLY_HINTS` renders flight refusals. The code is the server's word
 * and is always reported alongside. A named code the handler never sends
 * (4, 6, 8, 9) renders as its bare name, and an unknown one as its number.
 *
 * 3 is `GetNPCIfCanInteractWith` failing, and range is the case runs hit; the
 * same check also fails on an NPC that is not a vendor, a hostile one, or a
 * dead character.
 */
const SELL_REFUSAL_HINTS: Record<number, string> = {
  1: "refused: you do not have that item (SELL_ERR_CANT_FIND_ITEM) — re-read state.bag() for its guid",
  2: "refused: the vendor will not buy that item (SELL_ERR_CANT_SELL_ITEM) — no sell price, a non-empty bag, or count over the stack",
  3: "refused: too far from the vendor, or it is not a vendor (SELL_ERR_CANT_FIND_VENDOR) — move within 5 yards and retry",
  // Sent alongside SMSG_INVENTORY_CHANGE_FAILURE EQUIP_ERR_TOO_MUCH_GOLD.
  5: "refused: the sale would take your money past the gold cap (SELL_ERR_UNK)",
  7: "refused: this vendor does not buy items (SELL_ERR_CANT_SELL_TO_THIS_MERCHANT) — sell to another vendor",
};

/** The hint a sell refusal carries: the sentence for a code the handler sends, else its name, else its number. */
function sellRefusalHint(result: number): string {
  const sentence = SELL_REFUSAL_HINTS[result];
  if (sentence !== undefined) return sentence;
  const name = SELL_RESULT_NAMES[result];
  return name !== undefined ? `refused (${name})` : `refused (SellResult ${result}, a code the SDK does not name)`;
}

/**
 * The `timeout` hint. The pinned core answers every sale it handles except one:
 * an item still refundable from its purchase is dropped without a packet.
 */
const SELL_TIMEOUT_HINT = "no answer from the server — the item is still in your bags; re-read state.bag() before retrying";

/**
 * `SMSG_INVENTORY_CHANGE_FAILURE.result` — the 3.3.5a `InventoryResult` enum
 * (`EQUIP_ERR_*` in the pinned core's `Item.h`), as the short sentence a client
 * would put on screen for it.
 *
 * Every inventory refusal the game makes arrives as one of these numbers and
 * nothing else, and a run was observed reverse-engineering "reason 60" into
 * "in combat" from context. The number stays the
 * server's word and is always reported alongside; this table only names it.
 * Naming is not softening game semantics — the client shows this text too —
 * and it says nothing about what to do next.
 *
 * Codes whose only client string is empty (`EQUIP_ERR_OK`, `EQUIP_ERR_NONE`,
 * the gap at 83) are absent on purpose, and an unknown code renders without
 * text rather than with a guess.
 */
const INVENTORY_RESULT_TEXT: Record<number, string> = {
  1: "your level is too low for that item",
  2: "you do not have the skill it requires",
  3: "that item does not go in that slot",
  4: "that bag is full",
  5: "a bag with things in it cannot go inside another bag",
  6: "bags with things in them cannot be traded",
  7: "only ammo can go there",
  8: "your class has no proficiency for that weapon or armour type",
  9: "no equipment slot is free for it",
  10: "this character can never use that item",
  11: "this character can never use that item",
  12: "no equipment slot is free for it",
  13: "a two-handed weapon is equipped — that blocks an off-hand or shield",
  14: "you cannot dual wield",
  15: "that item does not go into a bag",
  16: "that item does not go into a bag",
  17: "you cannot carry any more of that",
  18: "no equipment slot is free for it",
  19: "that item does not stack",
  20: "that item cannot be equipped",
  21: "those two items cannot be swapped",
  22: "that inventory slot is empty",
  23: "no item was found at that address",
  24: "a soulbound item cannot be dropped that way",
  25: "you are out of range",
  26: "you tried to split off more than the stack holds",
  27: "the stack could not be split",
  28: "a reagent is missing",
  29: "you do not have enough money",
  30: "that is not a bag",
  31: "that can only be done with empty bags",
  32: "you do not own that item",
  33: "you can equip only one quiver",
  34: "that bag slot has not been bought yet",
  35: "you are too far from the bank",
  36: "the item is locked",
  37: "you are stunned",
  38: "you are dead",
  39: "you cannot do that right now",
  40: "the server reported an internal bag error",
  41: "you can equip only one bolt container",
  42: "you can equip only one ammo pouch",
  43: "a stack cannot be wrapped",
  44: "an equipped item cannot be wrapped",
  45: "a wrapped item cannot be wrapped again",
  46: "a soulbound item cannot be wrapped",
  47: "a unique item cannot be wrapped",
  48: "bags cannot be wrapped",
  49: "that has already been looted",
  50: "your bags are full",
  51: "your bank is full",
  52: "the vendor is sold out of that",
  53: "that bag is full",
  54: "no item was found at that address",
  55: "that item does not stack",
  56: "that bag is full",
  57: "the vendor is sold out of that",
  58: "that object is busy",
  60: "not while in combat",
  61: "not while disarmed",
  62: "that bag is full",
  63: "your rank is too low",
  64: "your reputation is too low",
  65: "you are carrying too many special bags of that kind",
  66: "you cannot loot that right now",
  67: "you can have only one of that unique-equipped item",
  68: "the vendor wants items you do not have",
  69: "you do not have enough honor points",
  70: "you do not have enough arena points",
  71: "you already have as many of that gem socketed as are allowed",
  72: "a soulbound item cannot be mailed",
  73: "a stack cannot be split while prospecting",
  75: "you already have as many of that gem socketed on equipped items as are allowed",
  76: "you already have that unique-equipped gem socketed",
  77: "you cannot carry that much gold",
  78: "not during an arena match",
  79: "that item cannot be traded",
  80: "your personal arena rating is too low",
  81: "equipping that will bind it to you — confirmation is needed",
  82: "that item belongs to another character",
  84: "you already have as many items of that category as are allowed",
  85: "you already have as many gems of that category socketed as are allowed",
  86: "the item's scaling level would be exceeded",
  87: "your level is too low to buy that",
  88: "it needs a talent you have not taken",
  89: "you already have as many items of that category equipped as are allowed",
};

/**
 * The client-visible sentence for an `InventoryResult` code, or `undefined`
 * for one the SDK does not name. Exported because the runner names the code on
 * the raw `SMSG_INVENTORY_CHANGE_FAILURE` event line too, and the two must read
 * from one table.
 */
export function inventoryResultText(result: number): string | undefined {
  return INVENTORY_RESULT_TEXT[result];
}

/**
 * Is this `SMSG_INVENTORY_CHANGE_FAILURE` the verdict on the move we just sent?
 *
 * `result` 0 is `EQUIP_ERR_OK` and not a refusal at all, and a refusal that
 * names a different item — a background loot's bag-full landing mid-wait — is
 * somebody else's answer. A failure that carries no guid, or a wait that knows
 * none, cannot be told apart from ours and is taken as ours. Shared so equip
 * and the bank moves read the same event the same way.
 */
function isOwnInventoryFailure(d: InventoryChangeFailureData, guid: string | undefined): boolean {
  if (d.result === 0) return false;
  return d.itemGuid === undefined || guid === undefined || guidKey(d.itemGuid) === guid;
}

/** A character's glyph slots (`MAX_GLYPH_SLOT_INDEX`): `useItem`'s `glyphSlot` is 0 to one less. */
const GLYPH_SLOTS = 6;

/** Inventory slots below this are equipment and bag slots; 23-38 are backpack. */
const BACKPACK_FIRST_SLOT = 23;

/** One row of a trainer's list, plus what the SDK could derive about it. */
export interface TrainerSpell extends TrainerSpellData {
  /** True when `state` is green: the server will teach this right now. */
  readonly learnable: boolean;
  /**
   * Whether the observed money covers `cost`. `undefined` while money is
   * unobserved (it is a self-only PRIVATE update field, so it is absent until
   * an update block has carried it) — never guessed.
   */
  readonly affordable: boolean | undefined;
}

/** What a trainer teaches. An empty `spells` is an answer, not a failure. */
export type TrainerListResult =
  | {
      readonly ok: true;
      /** 0 class, 1 mount, 2 tradeskill, 3 pet — the server's own classification. */
      readonly trainerType: number;
      readonly spells: readonly TrainerSpell[];
    }
  /** Nothing was sent: the cached positions put the trainer out of reach (`distance`, in yards). */
  | { readonly ok: false; readonly status: "too_far"; readonly spells: readonly TrainerSpell[]; readonly distance: number; readonly hint: string };

/**
 * The outcome of buying one spell, as a value: `buy_failed` is the
 * server answering the question that was asked, not the call being wrong.
 * `reason` is the raw `SMSG_TRAINER_BUY_FAILED` code.
 */
export type BuySpellResult =
  | {
      readonly ok: true;
      readonly status: "learned";
      readonly spellId: number;
      /** The spells it put in your book when they are not `spellId` itself: a profession's rank teaches the ones you cast. */
      readonly learned?: readonly { readonly spellId: number; readonly name: string | undefined }[];
    }
  | {
      readonly ok: false;
      readonly status: "buy_failed";
      readonly spellId: number;
      readonly reason: number;
      readonly hint: string;
    }
  /** Nothing was sent: the cached positions put the trainer out of reach (`distance`, in yards). */
  | { readonly ok: false; readonly status: "too_far"; readonly spellId: number; readonly distance: number; readonly hint: string };

export interface TrainerOptions {
  /** How long to wait for the server's answer, in ms. Default 10000. */
  timeout?: number;
}

export interface TalentTreeOptions {
  /** How long to wait for the module's WB_TALENT_TREE answer, in ms. Default 10000. */
  timeout?: number;
}

export interface ResetTalentsOptions {
  /** How long to wait for each server answer (menu, confirm, talents), in ms. Default 10000. */
  timeout?: number;
  /**
   * Which gossip option is the respec. Default: the option whose text
   * mentions "unlearn" (the stock "I wish to unlearn my talents."). A visible
   * text (exact or unique substring) or an `optionId` from `state.lastGossip(guid)`.
   */
  option?: string | number;
}

/** Why a pet call sent nothing. Each is a state of the world the SDK can see before dispatching, never a server verdict. */
export type PetRefusalStatus = "no_pet" | "unknown_spell" | "ambiguous_spell" | "passive_spell" | "unknown_reaction";

/**
 * The outcome of a pet order. `sent` is an ack — the pet action bar has no
 * "done" packet, so the verdict is `SMSG_PET_ACTION_FEEDBACK` /
 * `SMSG_PET_CAST_FAILED` on the stream and `state.pet()` afterwards. The
 * refusals are the SDK declining to act on what it can already see (no pet,
 * a spell the pet does not have), each with a hint the harness delivers.
 */
export type PetActionResult =
  | { readonly ok: true; readonly status: "sent"; readonly ack: ActionResponse }
  | { readonly ok: false; readonly status: PetRefusalStatus; readonly hint: string };

/** The outcome of `inviteToGroup`: the server's `SMSG_PARTY_COMMAND_RESULT` on the invite. */
export type InviteResult = { ok: true; status: "invited"; name: string } | { ok: false; status: "refused"; name: string; result: number; hint: string };

export interface GroupOptions {
  /** How long to wait for the server's answer, in ms. Default 10000. */
  timeout?: number;
}

export interface MailOptions {
  /** How long to wait for the server's answer, in ms. Default 10000. */
  timeout?: number;
}

/** Why `lootRoll` sent nothing: what the SDK can see before dispatching, never a server verdict. */
export type LootRollRefusalStatus = "no_pending_roll" | "ambiguous_roll" | "roll_not_allowed";

/**
 * The outcome of `lootRoll`. `rolled` is the server's echo of the
 * counted vote (`SMSG_LOOT_ROLL` for this character). That first echo is only
 * an acknowledgement of the button — `Group::CountRollVote` sends it with
 * rollNumber 0 for need and 128 for pass / greed / disenchant, and with
 * rollType 0 (pass) for a need — so `roll` is undefined on it and `choice` is
 * the button that was pressed, not a re-read of the wire. The number actually
 * rolled arrives later, in the per-voter `SMSG_LOOT_ROLL` batch
 * `Group::CountTheRoll` broadcasts once every vote is in, alongside
 * `SMSG_LOOT_ROLL_WON` (or `SMSG_LOOT_ALL_PASSED`). A won item is stored by
 * `CountTheRoll` with no `SMSG_ITEM_PUSH_RESULT` at all: it shows up only as
 * the object update `state.bag()` folds, so poll the bag rather than waiting
 * for a push.
 */
export type LootRollResult =
  | {
      readonly ok: true;
      readonly status: "rolled";
      readonly rollGuid: string;
      readonly choice: RollChoice;
      readonly roll: number | undefined;
      readonly item: { readonly itemId: number; readonly name: string | undefined };
    }
  | { readonly ok: false; readonly status: LootRollRefusalStatus; readonly hint: string };

export interface LootRollOptions {
  /** How long to wait for the server to echo the vote, in ms. Default 10000. */
  timeout?: number;
}

/**
 * The outcome of `readItem`. `read` carries the pages in order and
 * `text` as one string. `no_item` is a bag address or name that holds
 * nothing; `not_readable` is the server's (or the template's) word that there
 * is nothing to read on it.
 */
export type ReadItemResult =
  | {
      readonly ok: true;
      readonly status: "read";
      readonly item: { readonly bag: number; readonly slot: number; readonly guid: string; readonly itemId: number | undefined; readonly name: string | undefined };
      readonly pages: readonly string[];
      readonly text: string;
    }
  | { readonly ok: false; readonly status: "no_item" | "not_readable"; readonly hint: string };

export interface ReadItemOptions {
  /** How long to wait for each server answer (the read ack, the pages), in ms. Default 10000. */
  timeout?: number;
}

/**
 * The outcome of `questAreas`. `answered` lists each quest asked with its
 * objective areas (`pois`, empty when the server has none for it).
 * `no_quests` is an empty quest log; `not_in_log` names a quest the log does
 * not hold, which the server would answer with nothing.
 */
export type QuestAreasResult =
  | {
      readonly ok: true;
      readonly status: "answered";
      readonly quests: readonly { readonly questId: number; readonly title: string | undefined; readonly pois: readonly QuestPoi[] }[];
    }
  | { readonly ok: false; readonly status: "no_quests" | "not_in_log"; readonly hint: string };

export interface QuestAreasOptions {
  /** How long to wait for each server answer, in ms. Default 10000. */
  timeout?: number;
}

/** What `sendMail` attaches: carried items by the `bag`/`slot` `state.bag()` lists them under, or by name. */
export interface SendMailOptions extends MailOptions {
  /** Copper to enclose. */
  money?: number;
  /** Cash-on-delivery the recipient pays to take the items. */
  cod?: number;
  /** Up to 12 carried items, each `{ bag, slot }` or the item's name (exact, else a unique substring). */
  items?: readonly ({ bag: number; slot: number } | string)[];
}

/** The outcome of a mail action, as the server's `SMSG_SEND_MAIL_RESULT` said it. */
export type MailResult =
  | { ok: true; status: "sent" | "money_taken" | "item_taken" | "deleted" | "returned"; mailId: number }
  | { ok: false; status: "refused"; mailId: number; result: number; inventoryResult: number | undefined; hint: string }
  /** The SDK sent nothing: no mailbox frame is open, or the item named is not carried. */
  | { ok: false; status: "no_mailbox" | "no_item"; hint: string }
  /** The SDK sent nothing: the cached positions put the open mailbox out of reach (`distance`, in yards). */
  | { ok: false; status: "too_far"; distance: number; hint: string };

export interface AuctionOptions {
  /** How long to wait for the server's answer, in ms. Default 10000 for a list, 5000 for a post, bid or cancel. */
  timeout?: number;
}

/** What `searchAuctions` can sort by. */
export const AUCTION_SORTS = ["buyout", "bid", "name", "level", "quality", "timeLeft", "count", "seller"] as const;
export type AuctionSort = (typeof AUCTION_SORTS)[number];
const AUCTION_SORT_WORDS = caseFoldedVocabulary(AUCTION_SORTS);

/** The filters of the client's browse tab. Every one left out matches anything. */
export interface AuctionSearchOptions extends AuctionOptions {
  /** Part of the item's name, any case. */
  name?: string;
  /** The item's required level, at least and at most. The server reads `maxLevel` only with a `minLevel`. */
  minLevel?: number;
  maxLevel?: number;
  /** Item class, subclass and equip slot, numbered as the item's own `class`, `subClass` and `inventoryType`. */
  class?: number;
  subClass?: number;
  inventoryType?: number;
  /** The lowest quality: 0 poor, 1 common, 2 uncommon, 3 rare, 4 epic. */
  quality?: number;
  /** Only what this character can use now. */
  usable?: boolean;
  /** Default "buyout", cheapest first; an auction with no buyout sorts as 0. */
  sort?: AuctionSort;
  descending?: boolean;
  /** The first row to return: 0, then the last answer's `nextOffset`. */
  offset?: number;
}

/** What to post, and for how much: copper for the whole stack. */
export interface PostAuctionOptions extends AuctionOptions {
  /** The starting bid. */
  bid: number;
  buyout?: number;
  /** 12, 24 or 48. Default 24. */
  hours?: 12 | 24 | 48;
  /** How many of the stack to post. Default all of it. */
  count?: number;
}

/** The SDK sent nothing: no auction house is open, or the auctioneer is out of reach (`distance`, in yards). */
export type AuctionNotAtHouse = { ok: false; status: "no_auctioneer"; hint: string } | { ok: false; status: "too_far"; distance: number; hint: string };

/** One page of auctions. `total` counts every match; `nextOffset` is the next page's `offset`, undefined on the last. */
export type AuctionListResult =
  | { ok: true; status: "listed"; auctions: AuctionRow[]; total: number; nextOffset: number | undefined }
  /** The request went out and the server said nothing, which is how it refuses one. */
  | { ok: false; status: "no_answer"; hint: string }
  | AuctionNotAtHouse;

/** What the server said of a post, a bid or a cancel, or why the SDK did not send it. */
export type AuctionRefusal =
  | { ok: false; status: "refused"; error: number; hint: string }
  /** The SDK sent nothing: a check the client makes itself, because the server drops such a call without a word. */
  | { ok: false; status: "no_item" | "bid_too_low" | "not_enough_money" | "not_listed" | "no_buyout"; hint: string }
  /** The call went out and the server said nothing, which is how it refuses most of them. */
  | { ok: false; status: "no_answer"; hint: string }
  | AuctionNotAtHouse;

/** `deposit` is the copper the client's sell tab shows for the stack, taken at posting; undefined when the item's vendor price is not known. */
export type PostAuctionResult = { ok: true; status: "posted"; auctionId: number; deposit: number | undefined } | AuctionRefusal;
export type BidAuctionResult = { ok: true; status: "bid" | "bought"; auctionId: number } | AuctionRefusal;
export type CancelAuctionResult = { ok: true; status: "cancelled"; auctionId: number } | AuctionRefusal;

export interface ArenaOptions {
  /** How long to wait for the server's answer, in ms. Default 5000 for the queue, 30000 to enter or leave a match. */
  timeout?: number;
}

export interface JoinArenaOptions extends ArenaOptions {
  /** Players a side. */
  size: 2 | 3 | 5;
  /** Queue your whole party as one side; you must lead it and it must be `size` strong. Default false: you alone, sided with whoever the queue finds. */
  group?: boolean;
}

/** The SDK sent nothing: a check the client makes itself, because the server drops such a call without a word. */
export type ArenaDeclined = { ok: false; status: "not_leader" | "in_match" | "not_invited" | "in_combat" | "not_in_arena"; hint: string };

/** `queued` is the server's own word (its status packet); everyone in the group gets it. */
export type JoinArenaResult =
  | { ok: true; status: "queued"; arena: ArenaState }
  | { ok: false; status: "refused"; result: number; hint: string }
  /** The request went out and the server said nothing, which is how it refuses one. */
  | { ok: false; status: "no_answer"; hint: string }
  | { ok: false; status: "too_far"; distance: number; hint: string }
  | ArenaDeclined;

export type AcceptArenaResult = { ok: true; status: "entered"; arena: ArenaState } | { ok: false; status: "no_answer"; hint: string } | ArenaDeclined;
export type LeaveArenaResult = { ok: true; status: "left_queue" | "left_match" } | { ok: false; status: "no_answer"; hint: string } | ArenaDeclined;

export interface BankOptions {
  /** How long to wait for the item to move (or the server to refuse), in ms. Default 10000. */
  timeout?: number;
}

/** The outcome of `bankDeposit` / `bankWithdraw`: the item's new place, or the server's `SMSG_INVENTORY_CHANGE_FAILURE`. */
export type BankMoveResult =
  | { ok: true; status: "moved"; guid: string; bag: number; slot: number }
  | { ok: false; status: "refused"; guid: string; result: number; hint: string }
  /** The SDK sent nothing: no bank frame is open, or nothing answers to the bag/slot or name given. */
  | { ok: false; status: "no_bank" | "no_item"; hint: string }
  /** The SDK sent nothing: the cached positions put the banker out of reach (`distance`, in yards). */
  | { ok: false; status: "too_far"; distance: number; hint: string };

/**
 * The outcome of `resetTalents`, as a value. `reset` is the server's
 * `SMSG_TALENTS_INFO` after the confirm with every rank gone and the points
 * back (`cost` is what the trainer charged, from its confirm). `refused` is
 * the handler's guid-0 confirm: nothing to reset, or not enough money.
 */
export type ResetTalentsResult =
  | {
      readonly ok: true;
      readonly status: "reset";
      readonly cost: number;
      readonly talents: TalentState;
    }
  | {
      readonly ok: false;
      readonly status: "refused";
      readonly cost: number;
      readonly hint: string;
    }
  /** The SDK sent no confirm: the menu that opened has no unlearn option to choose. */
  | {
      readonly ok: false;
      readonly status: "no_option";
      readonly hint: string;
    }
  /** Nothing was sent: the cached positions put the trainer out of reach (`distance`, in yards). */
  | { readonly ok: false; readonly status: "too_far"; readonly distance: number; readonly hint: string };

export interface EquipOptions {
  /**
   * How long to wait for the server's verdict, in ms, before answering
   * `unconfirmed`. Default 3000 — the server answers `CMSG_AUTOEQUIP_ITEM`
   * within a round trip, and a loop over several items should not be able to
   * eat a snippet's whole budget.
   */
  timeout?: number;
}

/**
 * The outcome of one equip, as a value. The server answers
 * `CMSG_AUTOEQUIP_ITEM` either by moving the item into an equipment slot —
 * visible as the character's own `invSlot` update fields — or with
 * `SMSG_INVENTORY_CHANGE_FAILURE` carrying an `InventoryResult` code, and
 * `equipItem` reports which of those happened rather than that the packet was
 * sent (fleet-nav-probe-sonnet-20260822-c3: a level-5 paladin got `ok: true`
 * six times for an axe and a shield that never left the bag).
 *
 * `unconfirmed` is the honest third answer: neither signal arrived in time, so
 * nothing was observed — re-read `state.bag()` rather than assume either way.
 */
export type EquipItemResult =
  | {
      readonly ok: true;
      readonly status: "equipped";
      readonly bag: number;
      readonly slot: number;
      readonly itemId: number | undefined;
      readonly name: string | undefined;
      /** The equipment slot it landed in, when the cache saw it arrive. */
      readonly equippedSlot: number | undefined;
      /**
       * What was worn in that slot before, now swapped into the bags; undefined
       * when the slot was observed empty, or when the landing was not seen.
       */
      readonly replaced: { readonly itemId: number | undefined; readonly name: string | undefined } | undefined;
    }
  | {
      readonly ok: false;
      readonly status: "not_equipped";
      readonly bag: number;
      readonly slot: number;
      readonly itemId: number | undefined;
      readonly name: string | undefined;
      /** Raw `InventoryResult` code from `SMSG_INVENTORY_CHANGE_FAILURE`. */
      readonly reason: number;
      /** The level the item needs, when the refusal named one. */
      readonly requiredLevel: number | undefined;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "unconfirmed";
      readonly bag: number;
      readonly slot: number;
      readonly itemId: number | undefined;
      readonly name: string | undefined;
      readonly hint: string;
    }
  /** Nothing was sent: the name given matches nothing carried, or matches more than one thing. */
  | {
      readonly ok: false;
      readonly status: "no_item";
      readonly hint: string;
    };

export interface SellOptions {
  /**
   * How long to wait for the server's verdict, in ms, before answering
   * `timeout`. Default 3000 — the server answers `CMSG_SELL_ITEM` within a
   * round trip, and a loop selling a bagful should not be able to eat a
   * snippet's whole budget.
   */
  timeout?: number;
}

/** What every `sellItem` answer says about the item it was about, as the bags last showed it. */
interface SellItemFacts {
  readonly itemGuid: string;
  readonly itemId: number | undefined;
  readonly name: string | undefined;
}

/**
 * The outcome of one sale, as a value. The pinned core accepts a sale with
 * update fields alone — the item leaves the bags (part of a stack: its count
 * drops) and `state.money` rises — and refuses one with `SMSG_SELL_ITEM`
 * carrying a `SellResult` code. `sellItem` reports which of those happened
 * rather than that the packet was sent: a freeplay run had eight sells made
 * ten yards from the vendor come back `ok: true`, every one refused with
 * `SELL_ERR_CANT_FIND_VENDOR`, and found out from its money and free slots.
 *
 * `timeout` is the honest third answer: neither arrived in time, so nothing
 * was observed — re-read `state.bag()` rather than assume either way.
 */
export type SellItemResult =
  | ({
      readonly ok: true;
      readonly status: "sold";
      /** How many were sold: the `count` asked for, else the whole stack (undefined when its size was never observed). */
      readonly count: number | undefined;
      /** Copper: the rise in `state.money` seen with the sale; undefined when money was unobserved before it or no rise arrived. */
      readonly earned: number | undefined;
    } & SellItemFacts)
  | ({
      readonly ok: false;
      readonly status: "refused";
      /** Raw `SellResult` code from `SMSG_SELL_ITEM`. */
      readonly result: number;
      /** The code's name in the pinned core (`SELL_ERR_CANT_FIND_VENDOR`); undefined for a code it does not define. */
      readonly reason: string | undefined;
      readonly hint: string;
    } & SellItemFacts)
  | ({
      readonly ok: false;
      readonly status: "timeout";
      readonly hint: string;
    } & SellItemFacts);

/**
 * The outcome of `learnTalent`, as a value. The server always
 * answers `CMSG_LEARN_TALENT` with a fresh `SMSG_TALENTS_INFO`, whether or
 * not it learned anything; `learned` is read off that answer.
 */
export type LearnTalentResult =
  | { readonly ok: true; readonly status: "learned"; readonly talentId: number; readonly rank: number; readonly talents: TalentState }
  | {
      readonly ok: false;
      readonly status: "not_learned";
      readonly talentId: number;
      readonly rank: number;
      readonly talents: TalentState;
      readonly hint: string;
    }
  /** Nothing was sent: the name given is not one talent of this class's tree, or the tree has not been read yet. */
  | {
      readonly ok: false;
      readonly status: "unknown_talent" | "ambiguous_talent" | "no_tree";
      readonly hint: string;
    };

export interface TaxiOptions {
  /** How long to wait for the server's window or verdict, in ms. Default 10000. */
  timeout?: number;
}

/** A flight destination: a known node's name (exact or unique substring) or its id. */
export type TaxiDest = string | number;

/**
 * The outcome of `activateTaxi`, as a value: the server's
 * `SMSG_ACTIVATETAXIREPLY`. `accepted` means the flight is starting — the
 * ride itself is `state.self.taxiFlight` turning true, and the landing is it
 * turning false again; no packet says "landed", so nothing here does either.
 * `refused` carries the server's reply code and the client-visible sentence
 * for it. `unanswered` is the one case the server answers with silence: two
 * known nodes no single flight path joins (`Player::ActivateTaxiPathTo`
 * returns without a reply), read as no reply within the timeout. `via` is the
 * chain's intermediate hops, empty for a single-hop flight.
 */
export type ActivateTaxiResult =
  | {
      readonly ok: true;
      readonly status: "accepted";
      readonly reply: 0;
      readonly from: TaxiNodeRef;
      readonly via: readonly TaxiNodeRef[];
      readonly to: TaxiNodeRef;
    }
  | {
      readonly ok: false;
      readonly status: "refused";
      /** Raw `ActivateTaxiReply` code (1..12). */
      readonly reply: number;
      readonly from: TaxiNodeRef;
      readonly via: readonly TaxiNodeRef[];
      readonly to: TaxiNodeRef;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status: "unanswered";
      readonly reply: undefined;
      readonly from: TaxiNodeRef;
      readonly via: readonly TaxiNodeRef[];
      readonly to: TaxiNodeRef;
      readonly hint: string;
    };

export interface DismountOptions {
  /** How long to wait for the mount to come off, in ms. Default 3000. */
  timeout?: number;
}

/**
 * The outcome of `dismount`, as a value. `dismounted` is `state.self.mounted`
 * observed false after the send. The refusals are read off the state cache
 * before anything is sent, because the server answers both with only a
 * system line.
 *
 * - `not_mounted`: `state.self.mounted` already says false; nothing was sent.
 * - `in_flight`: on a flight path (`state.self.taxiFlight`); the server keeps
 *   the rider mounted until the landing, so nothing was sent.
 * - `unconfirmed`: sent, and no update clearing the mount arrived in time.
 */
export interface JumpOptions {
  /** Jump forward at the run speed, as a running client jumps; in place without it. */
  forward?: boolean;
  /**
   * How long to wait for the landing, in ms. Default: the arc's own time to
   * its landing, as the module answers the jump, plus 2s, and never under
   * 5000 (a jump is under a second on level ground); 30000 when the module
   * found no landing under the arc (a fall into the void).
   */
  timeout?: number;
}

/**
 * The outcome of `jump`, as a value. `landed` is the module's report of the
 * landing (`WB_SELF_MOVE` cause `jump`): `position` where the body came
 * down, `fromZ` the height it left from, `swimming` when it came down in
 * deep water. The refusals are the module's, nothing sent: `moving` (a walk
 * is running: stop first), `falling` (already in the air), `flying` (in the
 * air on a flying mount), `in_flight` (a flight path or a server-driven
 * move), `stunned`, `rooted`, `swimming`, `on_transport`,
 * `controlling` (the client moves another unit). What ends a jump other than
 * its landing is what the client sees: `interrupted` when the character died
 * before the landing was reported (a fall into the void under the map, which
 * the server ends with death) or of the fall it landed from, `teleported` with `position` when the server put
 * it elsewhere first (a ghost under the map is sent to its graveyard).
 * `unconfirmed`: none of these within the timeout, by default the arc's own
 * time to its landing from the module's ack, or its whole span when the
 * module found no landing.
 */
export type JumpResult =
  | {
      readonly ok: true;
      readonly status: "landed";
      readonly position: UnitPosition;
      readonly fromZ: number;
      readonly swimming?: true;
    }
  | {
      readonly ok: false;
      readonly status: "teleported";
      /** Where the port put the character, as `state.self.position` has it. */
      readonly position: UnitPosition;
      readonly hint: string;
    }
  | {
      readonly ok: false;
      readonly status:
        | "moving"
        | "falling"
        | "flying"
        | "in_flight"
        | "stunned"
        | "rooted"
        | "no_control"
        | "swimming"
        | "on_transport"
        | "controlling"
        | "interrupted"
        | "unconfirmed"
        | (string & {});
      readonly hint: string;
    };

/** The least a jump waits for its landing, the old fixed wait: a short hop's arc is well inside it. */
const JUMP_WAIT_MS = 5_000;
/** How long past the arc's own `etaMs` the landing may take to be reported. */
const JUMP_LANDING_SLACK_MS = 2_000;
/** A jump the module found no landing for: the module's own bound on an arc (ARC_MAX_MS), within which the server ends a fall into the void. */
const JUMP_NO_LANDING_WAIT_MS = 30_000;
/** How high a jump's launch rises over where it left from (PROTOCOL.md, "jump": v²/2g), which the server's fall is charged from. */
const JUMP_RISE_YARDS = 1.64;
/** How long after a landing that can hurt the server's charge of the fall (its health update) is waited for. */
const JUMP_FALL_CHARGE_MS = 1_500;

/** The module's `jump` refusals (409), as `jump` words them. Proposed wording. */
const JUMP_REFUSALS: Readonly<Record<string, string>> = {
  moving: "a move is running; a jump is made standing: await sdk.stop(), then jump. Nothing was sent.",
  falling: "you are already in the air (a jump, a knockback or a fall); jump again once you have landed. Nothing was sent.",
  flying: "you are in the air on a flying mount; a flyer rises with moveTo(p, { fly: true }) instead. Nothing was sent.",
  rooted: "you are rooted and cannot jump until it wears off. Nothing was sent.",
  stunned: "you are stunned (state.self.stunned) and cannot jump until it wears off. Nothing was sent.",
  no_control: "the server has taken control of your character (a fear, a confusion, or the end of your arena match); jump once it gives it back (state.self.control). Nothing was sent.",
  in_flight: "the server is moving you (a flight path, a charge); jump once it has put you down. Nothing was sent.",
  swimming:
    "you are swimming, and a swimmer's jump key swims up: moveTo a point above you in the water, or on the shore, " +
    "to rise. Nothing was sent.",
  on_transport: "you are aboard a transport or a vehicle; jump once off it. Nothing was sent.",
  controlling: "you control another unit (state.self.control); it does not jump. Nothing was sent.",
};

export type DismountResult =
  | { readonly ok: true; readonly status: "dismounted" }
  | { readonly ok: false; readonly status: "not_mounted" | "in_flight" | "airborne" | "unconfirmed"; readonly hint: string };

/**
 * The outcome of `spellClick`, as a value. `sent` is the ack: the server
 * casts the unit's spellclick spell at the character (`Unit::HandleSpellClick`)
 * or does nothing, silently, and what follows is observed — a seat as
 * `state.self.vehicle`, a driving seat or a possession as
 * `state.self.control`. `no_spellclick`: the unit in view carries no
 * spellclick flag (nothing to click, or its seats are full); nothing was sent.
 */
export type SpellClickResult =
  | { readonly ok: true; readonly status: "sent"; readonly ack: RawActionResponse }
  | { readonly ok: false; readonly status: "no_spellclick"; readonly hint: string };

export interface LeaveVehicleOptions {
  /** How long to wait for the exit spline, in ms. Default 5000. */
  timeout?: number;
}

/**
 * The outcome of `leaveVehicle`, as a value. `left` is the exit spline
 * observed (`state.self.vehicle` cleared) after the send.
 *
 * - `not_in_vehicle`: `state.self.vehicle` is undefined; nothing was sent.
 * - `unconfirmed`: sent, and no exit spline arrived in time — the seat may
 *   not allow leaving (the server logs that and sends nothing), or the
 *   vehicle is mid-script.
 */
export type LeaveVehicleResult =
  | { readonly ok: true; readonly status: "left" }
  | { readonly ok: false; readonly status: "not_in_vehicle" | "unconfirmed"; readonly hint: string };

export interface ChangeSeatOptions {
  /** How long to wait for the new seat's boarding spline, in ms. Default 5000. */
  timeout?: number;
}

/**
 * The outcome of `changeSeat`, as a value. `seated` is the boarding spline
 * for the seat asked for observed (`state.self.vehicle.seat`) after the send.
 *
 * - `not_in_vehicle`: `state.self.vehicle` is undefined; nothing was sent.
 * - `unconfirmed`: sent, and no boarding spline for that seat arrived in
 *   time — the seat is taken, the current seat's flags forbid switching, or
 *   there is no such seat (the server refuses all three silently).
 */
export type ChangeSeatResult =
  | { readonly ok: true; readonly status: "seated"; readonly seat: number }
  | { readonly ok: false; readonly status: "not_in_vehicle" | "unconfirmed"; readonly hint: string };

export interface BindOptions {
  /** How long to wait for each of the three server answers (menu, confirm, bind point), in ms. Default 10000. */
  timeout?: number;
  /**
   * Which gossip option is the bind. Default: the option whose text contains
   * "home" (the stock "Make this inn your home."). A visible text (exact or
   * unique substring) or an `optionId` from `state.lastGossip(guid)`.
   */
  option?: string | number;
}

/**
 * The outcome of `bindAtInnkeeper`, as a value. `bound` is the server's
 * `SMSG_BINDPOINTUPDATE` after the confirm — the new hearthstone destination,
 * also on `state.self.bindPoint`. `too_far` is the cached positions putting
 * the innkeeper out of reach, nothing sent. Every other way the sequence can
 * end is an absence of a server answer and throws (`EventTimeoutError`), or an
 * SDK refusal to act (no such option on the menu) and throws too.
 */
export type BindResult =
  | {
      readonly ok: true;
      readonly status: "bound";
      readonly bindPoint: BindPoint;
    }
  /** Nothing was sent: the cached positions put the innkeeper out of reach (`distance`, in yards). */
  | { readonly ok: false; readonly status: "too_far"; readonly distance: number; readonly hint: string };

export interface ReclaimCorpseOptions {
  /**
   * The whole budget for the call, in ms: waiting out the reclaim delay, dispatching,
   * and confirming. Default 25000 — the same shape as `killTarget`'s, and for
   * the same reason: it fits under the runner's 30s snippet cap so an
   * in-snippet call returns a verdict instead of being abandoned mid-wait. A
   * death whose full 30s delay has not started burning down needs either a
   * larger `timeout` from a background routine, or a second call.
   */
  timeout?: number;
  /** How long each dispatch is given to be confirmed before it is re-sent, in ms. Default 2500. */
  attemptTimeout?: number;
}

/**
 * The outcome of one corpse reclaim, as a value.
 *
 * The core's handler (`WorldSession::HandleReclaimCorpseOpcode`) returns
 * *silently* for every refusal — alive, spirit not released, no corpse, the
 * reclaim delay not elapsed, further than `CORPSE_RECLAIM_RADIUS` (~39y) — so
 * there is no refusal packet to read and the verdict has to come from the
 * observable outcome instead.
 *
 * What is observed: `SMSG_DEATH_RELEASE_LOC` with `map: -1`, which is the
 * first thing `Player::ResurrectPlayer` sends (it clears the client's spirit-
 * healer marker), corroborated by the character's own health leaving the
 * ghost's body value of 1 (`BuildPlayerRepop` sets health to 1; a reclaim
 * restores 50%). `waitedMs` is the whole time the call spent, delay included.
 *
 * `unconfirmed` is the honest third answer: the dispatch went out and neither
 * signal was observed — re-read `state.self.health` rather than assume.
 */
export type ReclaimCorpseResult =
  | {
      readonly ok: true;
      readonly status: "reclaimed";
      /** Total ms this call spent, including waiting out the delay. */
      readonly waitedMs: number;
      /** The delay the server last announced (`SMSG_CORPSE_RECLAIM_DELAY`), when one was seen. */
      readonly delayMs: number | undefined;
      /** How many `CMSG_RECLAIM_CORPSE` this call sent. */
      readonly attempts: number;
      /**
       * The living creatures in view within `RECLAIM_CROWD_YARDS` of the
       * corpse when you came back, by name and count — present only when
       * there are any, whatever their reaction; `corpseHostiles` names the
       * hostile ones as they stood before the reclaim.
       */
      readonly note?: string;
      /**
       * The hostile creatures in view round the corpse when the call was
       * made, before any reclaim went out, as one line:
       * `"hostile within 20y of your corpse: Frostmane Shadowcaster L7 ×2"`,
       * or `"no hostile in view within 20y of your corpse"` from inside the
       * reclaim radius once every creature there has a reaction served.
       * Absent when neither can be said (`corpseHostiles`).
       */
      readonly corpseHostiles?: string;
    }
  | {
      readonly ok: false;
      readonly status: "not_reclaimed" | "unconfirmed";
      readonly waitedMs: number;
      readonly delayMs: number | undefined;
      readonly attempts: number;
      /**
       * Exactly one cause, the most specific the observations support:
       * `not_dead`, `not_released` (pre-flight); `corpse_in_instance` (the
       * corpse lies inside a dungeon and the ghost is outside it), `too_far`
       * (with `distance` and `radius`), `delay_not_elapsed` (with
       * `secondsLeft`), `wrong_map`, `no_corpse` (the server said there is
       * none), else `still_ghost`; and `no_observation` for `unconfirmed`.
       */
      readonly reason: ReclaimCorpseReason;
      /** Straight-line yards from the ghost to the corpse, height included as the core measures it, for `too_far`. */
      readonly distance?: number;
      /** The reclaim radius the core enforces (`CORPSE_RECLAIM_RADIUS`), for `too_far`. */
      readonly radius?: number;
      /** Whole seconds of the reclaim delay still to run, for `delay_not_elapsed`. */
      readonly secondsLeft?: number;
      /** Where the corpse is, when known (`state.self.corpse`). */
      readonly corpse?: CorpseLocation;
      /**
       * The hostile creatures in view round the corpse when the call was
       * made, before any reclaim went out, as one line:
       * `"hostile within 20y of your corpse: Frostmane Shadowcaster L7 ×2"`,
       * or `"no hostile in view within 20y of your corpse"` from inside the
       * reclaim radius once every creature there has a reaction served.
       * Absent when neither can be said (`corpseHostiles`).
       */
      readonly corpseHostiles?: string;
      readonly hint: string;
    };

export type ReclaimCorpseReason =
  | "not_dead"
  | "not_released"
  | "corpse_in_instance"
  | "too_far"
  | "delay_not_elapsed"
  | "wrong_map"
  | "no_corpse"
  | "still_ghost"
  | "no_observation";

/** Where `say` sends a line: local say, the party, a yell, or a whisper to one player. */
export type SayType = "say" | "party" | "yell" | "whisper";
const ROLL_CHOICE_WORDS = caseFoldedVocabulary(Object.keys(ROLL_VOTE) as RollChoice[]);
const SAY_TYPE_WORDS = caseFoldedVocabulary<SayType>(["say", "party", "yell", "whisper"]);

export interface SayOptions {
  /** Default "say". */
  type?: SayType;
  /** The player a whisper goes to, by name; only for `type: "whisper"`. */
  to?: string;
}

/** `ChatMsg` codes the core reads from `CMSG_MESSAGECHAT`, for the types `say` sends raw. */
const CHAT_MSG_CODE = { party: 0x02, yell: 0x06, whisper: 0x07 } as const;
/** The races whose own language is Common (7); every other playable race speaks Orcish (1). */
const ALLIANCE_RACES = new Set([1, 3, 4, 7, 11]);

/**
 * The language a client speaks by default: its race's, from our own `race`
 * update field or, before the self block, our char-enum row.
 */
function chatLanguage(state: StateCache): number {
  const self = state.self;
  const race =
    self.fields.get("race")?.value ??
    state.characters?.value.find((c) => c.guid === self.guid || (self.guid === undefined && c.name === self.name))?.race;
  if (race === undefined) {
    throw new Error("say(text, { type }): your race is not known yet, so the chat language cannot be chosen — log in first (createSession)");
  }
  return ALLIANCE_RACES.has(race) ? 7 : 1;
}

export interface AcceptResurrectionOptions {
  /** How long to wait for the resurrection after accepting, in ms. Default 15000. */
  timeout?: number;
}

/**
 * The outcome of `acceptResurrection`. `resurrected` is the resurrect observed
 * (`SMSG_DEATH_RELEASE_LOC { map: -1 }`, which every resurrection sends
 * first); `no_offer` means nothing was sent because no offer is pending;
 * `unconfirmed` means the accept went out and no resurrect was seen — the
 * server ignores an accept silently (alive, or the offer was replaced).
 */
export type AcceptResurrectionResult =
  | { readonly ok: true; readonly status: "resurrected"; readonly casterGuid: string }
  | { readonly ok: false; readonly status: "no_offer"; readonly hint: string }
  | { readonly ok: false; readonly status: "unconfirmed"; readonly casterGuid: string; readonly hint: string };

/**
 * `acceptGroupInvite` with no invitation pending: nothing was sent.
 * `inGroup` is whether `state.group()` shows you in a group already.
 */
export interface AcceptGroupInviteRefusal {
  readonly ok: false;
  readonly status: "no_offer";
  readonly inGroup: boolean;
  readonly hint: string;
}

export interface SpiritHealerOptions {
  /** How long to wait for the resurrection after the activation, in ms. Default 5000. */
  timeout?: number;
}

export interface RepairOptions {
  /** How long to wait for the repaired items' durability and the money to update after the repair is sent, in ms. Default 2000. */
  timeout?: number;
}

/** A worn or carried item below its maximum durability, as its tooltip's durability line reads. */
export interface DamagedItem {
  readonly guid: string;
  readonly name: string | undefined;
  readonly durability: { readonly current: number; readonly max: number };
}

/**
 * The outcome of `repairAll` once the packet went out: what a client sees
 * change. `cost` is the copper `state.money` went down by (absent when money
 * was not observed); `repaired` names the items that were damaged before and
 * are at their maximum now; `stillDamaged` lists the items still below it,
 * with `hint` saying why when there are any. Nothing damaged before is a
 * repair of nothing: `cost` 0, both lists empty.
 */
export interface RepairDone {
  readonly ok: true;
  readonly action: string;
  readonly cost?: number;
  readonly repaired: readonly string[];
  readonly stillDamaged: readonly DamagedItem[];
  readonly hint?: string;
}

/**
 * The outcome of `repairAll`: what the repair changed (`RepairDone`), or
 * `no_repair` when the NPC's observed flags carry no repair role and nothing
 * was sent.
 */
export type RepairAllResult = RepairDone | { readonly ok: false; readonly status: "no_repair"; readonly hint: string };

/**
 * The outcome of `spiritHealerActivate`. `resurrected` is the resurrect
 * observed (`SMSG_DEATH_RELEASE_LOC { map: -1 }`); `unconfirmed` means the
 * activation went out and nothing came back, with the yards to the healer
 * when its position is cached.
 */
export type SpiritHealerResult =
  | {
      readonly ok: true;
      readonly status: "resurrected";
      /**
       * Where you are now. The healer resurrects you, and when the graveyard
       * nearest your corpse is not the one nearest you the server then moves
       * you to it (`WorldSession::SendSpiritResurrect`, a same-map teleport
       * whose `MSG_MOVE_TELEPORT_ACK` lands before the alive fields), so this
       * can be another graveyard than the one whose healer you spoke to.
       * `position` and the zone and subzone names are the cache's
       * (`state.self`), undefined when unobserved.
       */
      readonly position: WorldPosition | undefined;
      readonly zone: string | undefined;
      readonly area: string | undefined;
    }
  | { readonly ok: false; readonly status: "unconfirmed"; readonly distance: number | undefined; readonly hint: string }
  /** Nothing was sent: the cached positions put the spirit healer out of reach (`distance`, in yards). */
  | { readonly ok: false; readonly status: "too_far"; readonly distance: number; readonly hint: string };

/**
 * Why a spirit healer said nothing, from what the client knows. The core's
 * handler returns silently when `GetNPCIfCanInteractWith` fails, and the one
 * cause a client can check is range: the run that earned this stood 14y away
 * and took the ack for a resurrection.
 */
function spiritHealerSilence(distance: number | undefined, timeout: number): string {
  const head = `no resurrection was observed within ${Math.round(timeout / 1000)}s`;
  if (distance === undefined) {
    return (
      `${head}. The server ignores the activation silently when the spirit healer is out of interact range ` +
      `(~${INTERACT_RANGE}y), and this SDK has no observed position for that guid: check state.units({ role: "spiritHealer" }) and its distance`
    );
  }
  if (distance > INTERACT_RANGE) {
    return (
      `${head}. You are ${distance}y from the spirit healer, and the server ignores the activation silently ` +
      `outside interact range (~${INTERACT_RANGE}y): moveTo it, then activate again`
    );
  }
  return (
    `${head}, at ${distance}y, inside interact range (~${INTERACT_RANGE}y), so range is not the cause. The server ` +
    `also ignores it when that guid is not a spirit healer you can talk to: re-read state.self.health`
  );
}

/**
 * Spell 7355, "Stuck": what the stock client's Help → "I'm stuck" button
 * casts (`CMSG_CAST_SPELL`, no target). Every character knows it (SkillLine
 * 183, granted to all races and classes); it may be cast while dead, takes
 * 10 s, is interrupted by moving, cannot be cast in combat, and has a
 * 5-minute cooldown. Its effect (`Spell::EffectStuck`) releases a body,
 * moves a ghost to the graveyard the server assigns to the area or zone it
 * stands in (the nearest of the graveyards linked to it, not of the world's:
 * GameGraveyard's GetClosestGraveyard), and for the living uses the
 * Hearthstone, or without a ready one moves the character up to 5 yards.
 */
const STUCK_SPELL = 7355;
/** The Hearthstone item `Spell::EffectStuck` looks for in the bags. */
const HEARTHSTONE_ITEM = 6948;
/** How long a first `unstuck()` stays armed for the confirming second call, in ms. */
const UNSTUCK_CONFIRM_MS = 60_000;

export interface UnstuckOptions {
  /**
   * The whole budget for the confirming call, in ms: the 10 s cast, then the
   * move the server makes. Default 20000, under the runner's 30 s snippet cap.
   */
  timeout?: number;
}

/**
 * The outcome of `unstuck()`. `confirm` is the first call: nothing was sent,
 * and the hint says what the server will do given your state now and that a
 * second call within 60 s does it. `moved` is the server's teleport observed
 * after the cast, with where you are now (the cache's `state.self`).
 * `cast_failed` is the server refusing or interrupting the cast, with its
 * reason. `unconfirmed` is a cast that went off, or no answer at all, with no
 * move observed.
 */
export type UnstuckResult =
  | { readonly ok: false; readonly status: "confirm"; readonly hint: string }
  | {
      readonly ok: true;
      readonly status: "moved";
      readonly position: WorldPosition | undefined;
      readonly zone: string | undefined;
      readonly area: string | undefined;
    }
  | { readonly ok: false; readonly status: "cast_failed"; readonly result: number; readonly reason: string | undefined; readonly hint: string }
  | { readonly ok: false; readonly status: "unconfirmed"; readonly hint: string };

/** What a confirmed `unstuck()` will do from the state the cache shows now, and how to confirm it. */
function unstuckConfirmText(state: StateCache, corpse: boolean): string {
  const head =
    'unstuck() is the game\'s Help → "I\'m stuck": it casts Stuck (spell 7355), a 10-second cast that moving ' +
    "interrupts and combat refuses, with a 5-minute cooldown. ";
  let effect: string;
  if (corpse) {
    effect =
      "You are dead and not released: it releases your spirit, as repop() does, to the graveyard the server " +
      "assigns to the area or zone you stand in, which may not be the nearest one. ";
  } else if (state.self.ghost?.value === true) {
    effect =
      "You are a ghost: the server moves you to the graveyard it assigns to the area or zone you stand in, which " +
      "may not be the nearest one and can be the one you were released at; your corpse stays where it is. ";
  } else {
    const home = state.self.bindPoint?.value.area.name;
    const hearth = state.bag().items.some((i) => i.itemId === HEARTHSTONE_ITEM);
    effect = hearth
      ? `You are alive and carry a Hearthstone: if it is off cooldown the server uses it, taking you to your bind point` +
        `${home ? ` (${home})` : ""} and putting the Hearthstone on its 30-minute cooldown; if it is still cooling down, ` +
        "it moves you up to 5 yards in a random direction instead. "
      : "You are alive and carry no Hearthstone: the server moves you up to 5 yards in a random direction. ";
  }
  return `${head}${effect}Nothing was sent. Call unstuck() again within ${UNSTUCK_CONFIRM_MS / 1000}s to do it.`;
}

/** Why a confirmed `unstuck()` cast did not go off, from the server's reason. */
function unstuckFailedHint(reason: string | undefined, result: number): string {
  const head = `Stuck was not cast: the server answered ${reason ?? `code ${result}`}`;
  const why =
    reason === "affecting_combat"
      ? ": it cannot be cast in combat"
      : reason === "not_ready"
        ? ": its 5-minute cooldown is still running"
        : reason === "moving"
          ? ": it cannot begin while you move, so stand still"
          : reason === "interrupted"
            ? ": its 10-second cast was interrupted (moving does that), so stand still until it ends"
            : reason === "not_mounted"
              ? ": it cannot be cast mounted, so dismount() first"
              : "";
  return `${head}${why}. A new attempt asks for confirmation again.`;
}

/**
 * How long after an own teleport a helper waits for the `WB_AREA` naming
 * where it landed, in ms: far past the world tick it takes, and short enough
 * that a port within one area (which sends none) costs little.
 */
const AREA_AFTER_PORT_MS = 500;

/**
 * How long `repop` waits for its own release to land, in ms: the port, the
 * graveyard marker and the ghost flag arrive within a world tick or two of
 * the dispatch, so this only bounds a release the server never makes (no
 * graveyard for the corpse's zone).
 */
const REPOP_SETTLE_MS = 3000;

/**
 * Whether an event moved our own character by teleport: a same-map port's
 * `MSG_MOVE_TELEPORT_ACK` under our guid, or a far port's `SMSG_NEW_WORLD`.
 */
function isOwnPort(e: StreamEvent, selfGuid: string | undefined): boolean {
  if (isDecodeError(e.data)) return false;
  if (isEvent(e, "SMSG_NEW_WORLD")) return true;
  return isEvent(e, "MSG_MOVE_TELEPORT_ACK") && selfGuid !== undefined && (e.data as MoveUpdateData).guid === selfGuid;
}

/**
 * How near the corpse a creature is named on a reclaim's result, in yards.
 * The harness's own choice, not the creatures' aggro radius (which no packet
 * carries): the a3 party runs' reclaims that died within seconds had packs
 * at 1-5y.
 */
const RECLAIM_CROWD_YARDS = 20;

/**
 * "Defias Worker ×5, Defias Watchman": the living creatures in view within
 * `yards` of a point (and, with `targeting`, only those whose target is that
 * guid), by name and count, most first; undefined when there are none. A
 * creature is a unit that is not a player, a pet or summon, or an NPC with
 * a service role — hostility itself is not observed.
 */
function creaturesNear(
  state: StateCache,
  at: { x: number; y: number } | undefined,
  yards: number,
  targeting?: string,
): string | undefined {
  const counts = new Map<string, number>();
  for (const u of state.units()) {
    if (u.type !== "unit" || u.dead !== false || u.ownerGuid !== undefined || u.roles.length > 0) continue;
    if (targeting !== undefined && u.targetGuid !== targeting) continue;
    if (at !== undefined && (u.x === undefined || u.y === undefined || Math.hypot(u.x - at.x, u.y - at.y) > yards)) continue;
    const name = u.name ?? `creature ${u.entry ?? u.guid}`;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (counts.size === 0) return undefined;
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, n]) => (n === 1 ? name : `${name} ×${n}`))
    .join(", ");
}

/**
 * "hostile within 20y of your corpse: Frostmane Shadowcaster L7 ×2, Rockjaw
 * Raider L6": the living creatures in view whose `reaction` is hostile (the
 * client's red name) within `RECLAIM_CROWD_YARDS` of the corpse, by name and
 * level, most first, at most `CORPSE_HOSTILE_NAMES` named and the rest
 * counted. A ghost is sent the units within sight of its corpse while it is
 * within sight of it, so "no hostile in view within 20y of your corpse" is
 * said only from inside the reclaim radius, and only when every living
 * creature that could be there has a reaction and a position served;
 * otherwise an empty list is undefined. Undefined too for a corpse on
 * another map, or inside a dungeon asked about from outside it.
 */
function corpseHostiles(state: StateCache, corpse: CorpseLocation): string | undefined {
  const here = state.self.position?.value;
  if (here === undefined || here.map !== corpse.map) return undefined;
  if (corpse.instanceMap !== undefined && here.map !== corpse.instanceMap) return undefined;
  const counts = new Map<string, number>();
  let unknown = false;
  for (const u of state.units()) {
    if (u.type !== "unit" || u.dead === true) continue;
    if (u.x === undefined || u.y === undefined) {
      unknown = true;
      continue;
    }
    if (Math.hypot(u.x - corpse.x, u.y - corpse.y) > RECLAIM_CROWD_YARDS) continue;
    if (u.reaction !== "hostile") {
      if (u.reaction === undefined) unknown = true;
      continue;
    }
    const name = u.name ?? `creature ${u.entry ?? u.guid}`;
    const label = u.level === undefined ? name : `${name} L${u.level}`;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  if (counts.size === 0) {
    const near = !unknown && Math.hypot(here.x - corpse.x, here.y - corpse.y) <= CORPSE_RECLAIM_RADIUS;
    return near ? `no hostile in view within ${RECLAIM_CROWD_YARDS}y of your corpse` : undefined;
  }
  const named = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = named.slice(0, CORPSE_HOSTILE_NAMES).map(([label, n]) => (n === 1 ? label : `${label} ×${n}`));
  const rest = named.slice(CORPSE_HOSTILE_NAMES).reduce((sum, [, n]) => sum + n, 0);
  return `hostile within ${RECLAIM_CROWD_YARDS}y of your corpse: ${shown.join(", ")}${rest > 0 ? ` +${rest} more` : ""}`;
}

/** How many distinct hostiles `corpseHostiles` names before it counts the rest. */
const CORPSE_HOSTILE_NAMES = 4;

/** How far own position may change in one observation before it reads as being moved rather than walking. */
const OWN_JUMP_YARDS = 50;

/** The `position moved` line: how far, where to, and the zone text there. */
function ownJumpNote(state: StateCache, at: WorldPosition, yards: number | undefined): string {
  const zone = state.self.zone?.value.name || undefined;
  const area = state.self.area?.value.name || undefined;
  const map = state.self.map?.value;
  const place = zone === undefined ? undefined : area === undefined || area === zone ? zone : `${zone} / ${area}`;
  const mapName = map !== undefined && map.id === at.map && map.name ? `${map.name}, map ${at.map}` : `map ${at.map}`;
  return (
    `${yards === undefined ? "you were moved to another map" : `you were moved ~${Math.round(yards)}y`} with no walk of your own, ` +
    `and are now at (${at.x.toFixed(1)}, ${at.y.toFixed(1)}, ${at.z.toFixed(1)})${place === undefined ? "" : ` in ${place}`} (${mapName})`
  );
}

/**
 * Move verdicts that mean the character never moved: the module refused the
 * request at planning (PROTOCOL.md's navigation vocabulary). A `drop` or a
 * `path_incomplete` can come after part of the walk, so neither is here.
 */
const NEVER_MOVED: ReadonlySet<string> = new Set(["too_far", "no_mesh", "start_off_mesh", "target_off_mesh"]);

/** `CORPSE_RECLAIM_RADIUS` in the core: a reclaim further than this is dropped silently. */
export const CORPSE_RECLAIM_RADIUS = 39;

/**
 * Yards past `CORPSE_RECLAIM_RADIUS` before `reclaimCorpse` refuses without
 * sending. The core measures in 3D and adds both objects' sizes (the corpse's
 * ~0.4y and the player's 1.5y combat reach) to the radius, so the SDK's 3D
 * distance only proves the refusal once it clears those too.
 */
const CORPSE_RECLAIM_SLACK = 3;

/**
 * The Spirit Healer's price, as a rule rather than a table: every equipped
 * item loses 25% durability, and from level 11 the character gets resurrection
 * sickness — one minute per level above 10, capped at ten minutes from level
 * 20 (a level-10-or-lower character gets none). Paraphrased game rule; no
 * client text.
 */
export function spiritHealerCost(level: number | undefined): string {
  const sickness =
    level === undefined
      ? "resurrection sickness from level 11 (1 min per level above 10, 10 min from level 20)"
      : level <= 10
        ? "no resurrection sickness at your level"
        : `${Math.min(10, level - 10)} min of resurrection sickness`;
  return `25% durability off every equipped item and ${sickness}`;
}

export interface RawActionResponse extends ActionResponse {
  /** The opcode name as sent. */
  readonly opcode: string;
  /** The body bytes as sent, hex. */
  readonly payload: string;
  /** One entry per payload field where a non-exact name resolved to a guid. */
  readonly resolved?: readonly ResolvedRef[];
}

/**
 * Connect to the module and (by default) subscribe to the event stream.
 *
 * The subscription is opened *before* any session exists, on purpose: the whole
 * login handshake — `SMSG_AUTH_RESPONSE`, `SMSG_CHAR_ENUM`,
 * `SMSG_LOGIN_VERIFY_WORLD` — is emitted while `POST /session` is still
 * blocking, and it is the only source for the character list and the starting
 * position. Connecting first is what makes the state cache complete.
 *
 * Before either, it asks `GET /health` which module protocol the server
 * speaks and refuses one this SDK cannot drive (`ModuleProtocolError`,
 * `version.ts`), so a mismatched pair fails here, by name, rather than as a
 * misparsed event later. A module that serves no protocol predates the field
 * and passes; a `/health` that does not answer is left to the calls that
 * follow, which report it in their own words.
 */
export async function connect(options: ConnectOptions): Promise<WrathClient> {
  const client = new WrathClient(options);
  let health: object | undefined;
  try {
    health = await client.health();
  } catch {
    health = undefined;
  }
  try {
    if (health !== undefined) checkModuleProtocol(health);
  } catch (err) {
    client.close();
    throw err;
  }
  if (options.subscribeEvents ?? true) {
    try {
      await client.events.connect();
    } catch (err) {
      // The client the caller never receives is the client nobody can close.
      // `events.connect()` rejects on a whole failed climb of the ladder
      // while the stream itself keeps retrying, so without
      // this every failed `connect()` leaks a reconnect ladder for the life of
      // the process. `close()` is the client's own cleanup for everything the
      // constructor started — the stream and the coalescing timers — so the
      // next thing the constructor starts is covered here for free.
      client.close();
      throw err;
    }
  }
  return client;
}

export class WrathClient {
  readonly token: string;
  readonly baseUrl: string;
  readonly events: EventStream;
  readonly state: StateCache;

  /**
   * The operator-bound game account. Authoritative when set; see ConnectOptions.account.
   *
   * This, the `#secret` below and `#fetchImpl` are ECMAScript private fields,
   * not TypeScript `private` (which Bun strips to an ordinary enumerable
   * property). The difference is the sandbox's: the snippet child shares the
   * ambient client object, and `#`-fields are absent from `Object.keys`,
   * `Object.getOwnPropertyNames`, `Reflect.ownKeys`, `JSON.stringify` and
   * `Bun.inspect`, so the leased credential the client holds cannot be read off
   * it (docs/CONTRACTS.md, the per-token secret scope; operator, 2026-10-19).
   */
  readonly #boundAccount: string | undefined;
  readonly #allowGm: boolean;
  readonly #secret: string | undefined;
  readonly #fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly defaultSignal: (() => AbortSignal | undefined) | undefined;
  private readonly deadlineAt: (() => number | undefined) | undefined;
  private readonly originOf: (() => number | undefined) | undefined;

  /** Hint-bearing failures since the last drain, by `action:status:origin`. See `ActionHint`. */
  private readonly actionHints = new Map<string, ActionHint>();
  /**
   * `questAreas`' own record of the server's last answer per quest, on this
   * client's clock, the quest-area queries in flight, and when the last ones
   * were sent: a loop that asks again and again is answered from these
   * rather than flooding the server (`QUEST_POI_PER_SECOND`).
   */
  private readonly poiAnswers = new Map<number, { pois: readonly QuestPoi[]; at: number }>();
  private readonly poiInFlight = new Set<{ ids: ReadonlySet<number>; reply: Promise<ReadonlyMap<number, readonly QuestPoi[]>> }>();
  private readonly poiSentAt: number[] = [];
  /**
   * When (this client's clock) a cast interrupt's death watch last saw the
   * character die inside the window (`CAST_DEATH_WINDOW_MS`): what
   * `settledByDeath` reads for an entry drained before the death landed.
   */
  private castDeathAt: number | undefined;

  /** `castSpell` casts awaiting the server's first word, by spell id (`castVerdict`). */
  private readonly pendingCasts = new Map<number, PendingCast>();
  /** The locks `409 locked` bodies named, by object guid: what a shut door's move hint says opens it (`doorOpensSentence`). */
  private readonly knownLocks = new Map<string, KnownLock>();

  /** Until when (epoch ms) a first `unstuck()` stays armed for the confirming call; undefined when not armed. */
  private unstuckArmedUntil: number | undefined;
  /**
   * The stretch of stranded refusals (`path_incomplete`, a climb's included)
   * whose first carried the unstuck() pointer: that refusal's moveId, in the
   * session epoch it was answered in. Undefined when no stretch is open.
   */
  private unstuckNamedFor: { readonly moveId: number; readonly epoch: number } | undefined;
  /** When each spell of ours last went off (`SMSG_SPELL_GO`, the module's stamp), for a `not_ready` to say (`notReadyDetail`). */
  private readonly ownCastAt = new Map<number, number>();
  /** The last cast of ours that went off, whatever the spell. */
  private lastOwnCast: { readonly spellId: number; readonly ts: number } | undefined;
  /** When this client last sent `CMSG_LOOT` (epoch ms): the server ends a cast in progress to open the window. */
  private ownLootAt: number | undefined;
  /** The last `cancelCast` this client sent: an interrupt of that spell after it is the cancel's own. */
  private ownCancel: { readonly at: number; readonly spellId: number } | undefined;
  /** The last selection this client sent, and the stream it was sent on (`isSelected`). */
  private ownSelection: { readonly guid: string; readonly seq: number; readonly epoch: number } | undefined;

  /**
   * The last `move_to` this client sent: when, and its moveId once acked. With
   * `lastMoveVerdictId` (the highest moveId a `WB_MOVE_RESULT` has answered
   * this session) it says whether the character is walking on our word
   * (`ownMoveSince`), which is what interrupts a cast it walks through.
   */
  private ownMove: { readonly sentAt: number; moveId: number | undefined; readonly epoch: number } | undefined;
  private lastMoveVerdictId = 0;
  /** The last few moveIds answered by a refusal that moves nothing (`NEVER_MOVED`), for a verdict that beats its ack. */
  private readonly unmovedIds = new Set<number>();

  /** Own position as `watchOwnJump` last saw it, with the session epoch it was seen in. */
  private lastOwnPosition: { readonly pos: WorldPosition; readonly seq: number; readonly epoch: number } | undefined;

  /**
   * The last `moveTo` the server refused without moving anything, kept for
   * `MOVE_REJECTION_MEMO_MS` so an identical repeat from the same spot is
   * answered (when the window runs out) rather than re-sent. One slot: a loop
   * re-asks its own last question, and anything else replaces this one.
   */
  private lastMoveRejection:
    | {
        /** Where the refused move was headed. */
        readonly point: MovePoint;
        /** Where the character was standing when it was refused. */
        readonly from: Point3;
        /** When the refusal came back (epoch ms). */
        readonly at: number;
        /** The status and recipe, so a short-circuited repeat tallies exactly as the call it repeats. */
        readonly status: string;
        readonly recipe: string | undefined;
        /** The verdict itself, returned again verbatim — it is the same verdict. */
        readonly result: MoveResult;
      }
    | null = null;

  constructor(options: ConnectOptions) {
    this.token = options.token;
    this.#boundAccount = options.account;
    this.#allowGm = options.allowGm === true;
    this.#secret = options.secret;
    const sig = options.signal;
    this.defaultSignal = sig === undefined ? undefined : typeof sig === "function" ? sig : () => sig;
    const dl = options.deadline;
    this.deadlineAt = dl === undefined ? undefined : typeof dl === "function" ? dl : () => dl;
    this.originOf = options.origin;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;

    const wsBase = options.eventsUrl ?? this.baseUrl.replace(/^http/, "ws");
    this.events = new EventStream({
      ...options.events,
      url: `${wsBase.replace(/\/+$/, "")}/events`,
      token: options.token,
      secret: options.secret,
    });
    this.state = new StateCache(options.state ?? {});
    this.state.onRecipeRead = (ids) => this.askForNames(ids);
    // Registered before the socket opens, so the cache sees every frame. The
    // cache first: the client-parity queries read what each event left in it.
    this.events.onAny((event: StreamEvent) => this.state.apply(event));
    this.events.onAny((event: StreamEvent) => this.clientParityQueries(event));
    this.events.on("SMSG_SPELL_GO", (event: StreamEvent) => {
      if (isDecodeError(event.data)) return;
      const d = event.data as SpellGoData;
      if (this.state.self.guid === undefined || guidKey(d.casterGuid) !== this.state.self.guid) return;
      this.ownCastAt.set(d.spellId, event.ts);
      this.lastOwnCast = { spellId: d.spellId, ts: event.ts };
    });
    this.events.onAny((event: StreamEvent) => this.castVerdict(event));
    this.events.onAny((event: StreamEvent) => this.watchOwnJump(event));
    this.events.on("WB_MOVE_RESULT", (e) => {
      if (isDecodeError(e.data)) return;
      if (this.ownMove !== undefined && this.ownMove.epoch !== this.events.epoch) {
        // A new session counts moveIds from 1 again.
        this.ownMove = undefined;
        this.lastMoveVerdictId = 0;
        this.unmovedIds.clear();
      }
      const d = e.data as MoveResultData;
      this.lastMoveVerdictId = Math.max(this.lastMoveVerdictId, d.moveId);
      // A stretch of stranded refusals ends when a move arrives (or a portal or teleport ends one).
      if (MOVE_SUCCEEDED.has(d.status)) this.unstuckNamedFor = undefined;
      // A move refused at planning never moved the character: it is no walk
      // of ours, whatever it was sent during.
      if (NEVER_MOVED.has(d.status) || rootedRefusal(d)) {
        this.unmovedIds.add(d.moveId);
        if (this.unmovedIds.size > 16) this.unmovedIds.delete(this.unmovedIds.values().next().value as number);
        if (this.ownMove?.moveId === d.moveId) this.ownMove = undefined;
      }
    });
    // A dungeon portal the server refused a ghost: the move that crossed it
    // still arrives, so this bodiless packet is the only word of it, and it
    // reaches the harness block from whichever caller walked there.
    this.events.on("SMSG_CORPSE_NOT_IN_INSTANCE", () => {
      this.tallyActionHint(undefined, "portal", "corpse_not_in_instance", corpseNotInInstanceHint(this.state));
    });
    // A portal refused in words (a dungeon's level gate, a closed instance):
    // likewise the only word of it, whichever caller walked there.
    this.events.on("SMSG_AREA_TRIGGER_MESSAGE", (e) => {
      if (isDecodeError(e.data)) return;
      this.tallyActionHint(undefined, "portal", "refused", areaTriggerRefusalHint([(e.data as AreaTriggerMessageData).text]));
    });
    // A roll frame opening is a client's popup: it reaches the harness block
    // whoever is looking, rebuilt from every open frame, since one tally
    // line holds one hint.
    this.events.on("SMSG_LOOT_START_ROLL", (e) => {
      if (isDecodeError(e.data)) return;
      const open = this.state.pendingRolls(e.ts);
      if (open.length > 0) this.tallyActionHint(undefined, "lootRoll", "open", openRollsHint(open, e.ts));
    });
  }

  /**
   * What a *helper* acts on, as a guid: a unit object, the opaque decimal guid
   * string, or the name of something in view (`resolveNamedTarget`) — the
   * three forms a client could reasonably mean. Raw actions keep `guidArg` and
   * take the guid string only: referent selection is what this bench measures,
   * and the SDK still never picks between two matches, it refuses and lists
   * them.
   */
  private targetGuid(target: GuidOrUnit, arg: string): string {
    return this.targetRef(target, arg).guid;
  }

  /**
   * The same resolution, keeping what it took to get there: a name that only
   * matched by substring or by the edit tier comes back with `resolved`, which
   * the helper folds into its result (`withResolved`). A guid, a unit object
   * and a normalised-exact name all resolve with nothing to report — case and
   * whitespace tolerance is always on and tells the caller nothing new.
   */
  private targetRef(target: GuidOrUnit, arg: string): TargetRef {
    if (typeof target === "string" && !GUID_TEXT.test(target.trim())) {
      const hit = resolveNamedTarget(this.state, target, arg);
      return isFuzzy(hit.tier)
        ? { guid: hit.guid, resolved: { input: target, name: hit.name, guid: hit.guid } }
        : { guid: hit.guid };
    }
    return { guid: guidKey(guidOf(target, arg)) };
  }

  /**
   * Run a guid-taking helper against a target given as a guid, a unit or a
   * name, and hand back its own result with `resolved` attached when the name
   * matched non-exactly. One place, so no helper drifts into reporting the
   * fuzz differently (or not at all).
   */
  private byName<T extends object>(
    target: GuidOrUnit,
    arg: string,
    run: (guid: string) => Promise<T>,
  ): Promise<WithResolved<T>> {
    // Deliberately not `async`: a bad referent must still throw where the
    // caller stands, so a non-async method like `setTarget` keeps rejecting
    // an object or a number synchronously as it always has.
    const ref = this.targetRef(target, arg);
    return run(ref.guid).then((out) => withResolved(ref, out));
  }

  /**
   * Record a hint-bearing failure for the harness to deliver. Only the status
   * recipe is kept, not the call-specific notes `withNotes` folds in (a budget
   * or timeout remark is already in the result and would vary per call).
   * Called on the caller's own path, so the caller's `origin` is current.
   */
  private noteActionHint(
    action: string,
    status: string,
    hint: string | undefined,
    point?: { x: number; y: number; z: number },
    cls?: HintClass,
  ): void {
    this.tallyActionHint(this.originOf?.(), action, status, hint, point, cls);
  }

  /**
   * The distance and the `too_far` hint when the cache proves `guid` out of
   * an interaction's reach (`interactOutOfReach`), else undefined and the call
   * goes out. `what` names the NPC or object in the hint.
   */
  private outOfReach(guid: GuidArg, what: string, range?: number): { distance: number; hint: string } | undefined {
    const distance = interactOutOfReach(this.state, guid);
    return distance === undefined ? undefined : { distance, hint: tooFarHint(what, distance, range) };
  }

  /**
   * `noteActionHint` with the origin given: for a failure the event stream
   * reports, whose handler runs in no caller's context. A routine's failures
   * and the current snippet's are tallied apart, so each line can say whose
   * code it was. `cls` marks an entry that is no failure of that code
   * (`ActionHint.nonFault`), or one whose cause may still turn out to be the
   * character's death (`ActionHint.settlesAt`).
   */
  private tallyActionHint(
    origin: number | undefined,
    action: string,
    status: string,
    hint: string | undefined,
    point?: { x: number; y: number; z: number },
    cls: HintClass = {},
  ): void {
    if (hint === undefined || hint.length === 0) return;
    const key = `${action}:${status}:${origin ?? ""}`;
    const prev = this.actionHints.get(key);
    if (prev === undefined && this.actionHints.size >= ACTION_HINT_MAX_KEYS) return;
    // A fault merged into a non-fault entry makes it a fault: a live
    // interrupt and one the death caused share a key.
    const nonFault = prev === undefined || prev.nonFault === cls.nonFault ? cls.nonFault : undefined;
    // The latest pending window holds the whole entry: a definite interrupt
    // merged with one still settling waits with it, and a death inside that
    // window takes both (rare: two interrupts of one routine between drains).
    const settlesAt = Math.max(prev?.settlesAt ?? 0, cls.settlesAt ?? 0);
    this.actionHints.set(key, {
      action,
      status,
      count: (prev?.count ?? 0) + 1,
      hint: prev === undefined ? hint : mergeHintText(prev.hint, hint),
      ...(point !== undefined ? { point: { x: point.x, y: point.y, z: point.z } } : {}),
      ts: Date.now(),
      ...(origin !== undefined ? { origin } : {}),
      ...(nonFault !== undefined ? { nonFault } : {}),
      ...(settlesAt > 0 ? { settlesAt } : {}),
    });
  }

  /**
   * Replace the hint of a tally entry still waiting to be drained, leaving its
   * count alone: a later observation that says more about the same failure.
   * Nothing is added once it has been drained. `byDeath` settles a pending
   * cause: the death made the failure (when it is the entry's only
   * occurrence), or it did not.
   */
  private rewordActionHint(origin: number | undefined, action: string, status: string, hint: string, byDeath?: boolean): void {
    const key = `${action}:${status}:${origin ?? ""}`;
    const prev = this.actionHints.get(key);
    if (prev === undefined) return;
    if (byDeath === undefined) {
      this.actionHints.set(key, { ...prev, hint });
      return;
    }
    const { settlesAt: _settled, ...rest } = prev;
    this.actionHints.set(key, { ...rest, hint, ...(byDeath && prev.count === 1 ? { nonFault: "death" as const } : {}) });
  }

  /**
   * Whether an entry still settling when it was drained (`settlesAt`) turned
   * out to be the character's death: the death landed after its interrupt and
   * inside its window. For a harness that holds such an entry's refusal until
   * `settlesAt`; not part of the model-facing surface.
   */
  settledByDeath(h: Pick<ActionHint, "ts" | "settlesAt">): boolean {
    const at = this.castDeathAt;
    return h.settlesAt !== undefined && at !== undefined && at >= h.ts && at <= h.settlesAt + CAST_DEATH_SLACK_MS;
  }

  /**
   * Take the recorded hint-bearing failures and clear the tally. Called by the
   * sandbox once per snippet; not part of the model-facing surface.
   */
  drainActionHints(): ActionHint[] {
    const out = [...this.actionHints.values()];
    this.actionHints.clear();
    return out;
  }

  // ------------------------------------------------ client-parity queries
  //
  // Queries a real 3.3.5a client fires on its own, without the player doing
  // anything, so that the state cache sees what the client's screen shows.
  // They are issued from the event fold, bounded the way the client bounds
  // them, and their failures are dropped: none of them is an action the model
  // asked for, and a session that is not in world simply has nothing to ask.
  //
  //  - `questgiver_status_query` once per questgiver-flagged unit/gameobject
  //    that comes into view (the client does this to draw the !/? marker),
  //    skipped when a status for that guid already arrived in the same burst.
  //    The core's unprompted login-time `SMSG_QUESTGIVER_STATUS_MULTIPLE` is
  //    empty (sent before visibility is populated; verified live 2026-08-22),
  //    so these per-guid queries are what populate the initial view — after
  //    every login, since the cache drops the last session's markers then,
  //    and for each questgiver back in view after a trip to another map.
  //  - `questgiver_status_multiple_query` when the quest log's membership or
  //    a quest's complete bit changes (the client re-requests every marker on
  //    a quest-log update; counters alone do not move a marker, so they do
  //    not trigger it).
  //  - `quest_query` once per quest id that appears in the log (the client's
  //    template fetch); re-issued if the quest leaves the log and returns.

  private readonly statusKnown = new Set<string>();
  private readonly statusPending = new Set<string>();
  private statusFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private multipleTimer: ReturnType<typeof setTimeout> | undefined;
  private questLogKey: string | undefined;
  private readonly questQueried = new Set<number>();
  /**
   * The seq of the latest quest exchange (`QUEST_EXCHANGE_EVENTS`, or the
   * newest event seen when a `QUEST_EXCHANGE_ACTIONS` action was acked): a
   * questgiver marker no newer than it is no answer for the marker
   * pre-checks (`freshQuestgiverMarkerOf`). Stamped from the synchronous
   * event fold, so a call made in the continuation of the event's own waiter
   * already sees it. Reset at login, where `seq` restarts and every marker
   * is dropped.
   */
  private questExchangeSeq = -1;

  private clientParityQueries(event: StreamEvent): void {
    if (isDecodeError(event.data) || ("schemaError" in event && event.schemaError !== undefined)) return;
    if (QUEST_EXCHANGE_EVENTS.has(event.opcode)) this.questExchangeSeq = Math.max(this.questExchangeSeq, event.seq);
    switch (event.opcode) {
      case "SMSG_UPDATE_OBJECT": {
        const d = event.data as { objects: readonly Record<string, unknown>[] };
        for (const block of d.objects) {
          if (block["update"] === "create" && block["self"] !== true) {
            const guid = block["guid"] as string;
            if (this.state.self.guid !== undefined && guid === this.state.self.guid) continue;
            const fields = (block["fields"] ?? {}) as Record<string, unknown>;
            const npcFlags = typeof fields["npcFlags"] === "number" ? fields["npcFlags"] : 0;
            const goType = typeof fields["goType"] === "number" ? fields["goType"] : -1;
            const isQuestGiver = (npcFlags & NPC_FLAG_QUESTGIVER) !== 0 || goType === GO_TYPE_QUESTGIVER;
            if (isQuestGiver && !this.statusKnown.has(guid)) this.statusPending.add(guid);
          } else if (block["update"] === "outOfRange") {
            for (const g of block["guids"] as string[]) this.forgetStatus(g);
          }
        }
        if (this.statusPending.size > 0 && this.statusFlushTimer === undefined) {
          this.statusFlushTimer = setTimeout(() => this.flushStatusQueries(), STATUS_QUERY_DEBOUNCE_MS);
        }
        break;
      }
      case "SMSG_DESTROY_OBJECT":
        this.forgetStatus((event.data as { guid: string }).guid);
        break;
      case "SMSG_LOGIN_VERIFY_WORLD":
        // A new session: the cache drops every marker from the last one, and
        // each questgiver the new session puts in view is asked again, as a
        // client asks for every marker after logging in.
        this.statusKnown.clear();
        this.statusPending.clear();
        this.questExchangeSeq = -1;
        break;
      case "SMSG_NEW_WORLD":
      case "WB_SESSION_STATE":
        // A new map: the cache has already evicted every object the old one
        // put in view (`state.apply` is subscribed before this handler), and
        // no out-of-range names them, so each is forgotten here and is first
        // sight again when it comes back into view, as for a client, whose
        // world load drops them all. A same-map arrival evicts nothing and so
        // forgets nothing.
        for (const guid of [...this.statusKnown, ...this.statusPending]) {
          if (!this.state.nearby.has(guid)) this.forgetStatus(guid);
        }
        break;
      case "SMSG_QUESTGIVER_STATUS": {
        const d = event.data as QuestGiverStatusData;
        this.statusKnown.add(d.guid);
        this.statusPending.delete(d.guid);
        break;
      }
      case "SMSG_QUESTGIVER_STATUS_MULTIPLE": {
        const d = event.data as QuestGiverStatusMultipleData;
        for (const row of d.statuses) {
          this.statusKnown.add(row.guid);
          this.statusPending.delete(row.guid);
        }
        break;
      }
      default:
        break;
    }
    this.trackQuestLog();
  }

  private forgetStatus(guid: string): void {
    this.statusKnown.delete(guid);
    this.statusPending.delete(guid);
  }

  private flushStatusQueries(): void {
    this.statusFlushTimer = undefined;
    const guids = [...this.statusPending];
    this.statusPending.clear();
    for (const guid of guids) {
      if (this.statusKnown.has(guid)) continue;
      this.statusKnown.add(guid);
      this.fireAndForget({ action: "questgiver_status_query", guid });
    }
  }

  private trackQuestLog(): void {
    const key = questLogKey(this.state.self.fields);
    if (key === this.questLogKey) return;
    const log = this.state.questLog;
    const first = this.questLogKey === undefined;
    this.questLogKey = key;
    const inLog = new Set(log.map((q) => q.questId));
    for (const id of this.questQueried) if (!inLog.has(id)) this.questQueried.delete(id);
    for (const id of inLog) {
      if (this.questQueried.has(id)) continue;
      this.questQueried.add(id);
      if (!this.state.quests.has(id)) this.fireAndForget({ action: "quest_query", questId: id });
    }
    // The first fold of the log is our own create block at login; the markers
    // for the initial view come from the per-guid spawn queries above, so no
    // refresh is owed yet — only a later change to the log earns one.
    if (first || this.multipleTimer !== undefined) return;
    this.multipleTimer = setTimeout(() => {
      this.multipleTimer = undefined;
      this.fireAndForget({ action: "questgiver_status_multiple_query" });
    }, STATUS_QUERY_DEBOUNCE_MS);
  }

  private fireAndForget(body: ActionBody): void {
    this.action(body).catch(() => {
      /* a client-parity query has no caller to report to */
    });
  }

  // ------------------------------------------------------------- endpoints

  /** GET /health. Module and world status; no auth, not session-scoped. */
  health(): Promise<HealthResponse> {
    return this.request("GET", "/health", undefined, healthResponseSchema);
  }

  /**
   * POST /session — create (or reuse) the character and enter the world.
   * Blocks server-side until the session is in the world or fails, up to 20s.
   *
   * Seeds the state cache with our own guid and name, which no event carries.
   * The answer and the login's `SMSG_LOGIN_VERIFY_WORLD` travel on different
   * sockets, so the answer can land first: with no own position held yet, it
   * waits for the first one to fold (`SESSION_POSITION_WAIT_MS` at most), so
   * `state.self.position` is there when it resolves. A first snippet that
   * read it straight after threw in 2 of 10 runs. The login's own create
   * block also ends the wait: the core sends it after the position
   * (`HandlePlayerLoginFromDB`), so a stream that brought one and not the
   * other has no position coming.
   */
  async createSession(request: Omit<CreateSessionRequest, "token" | "allowGm">): Promise<SessionResponse> {
    // Runtime guard: race/class must be numeric ids. A string like "hunter"
    // used to be silently coerced to 0 by the module and the server then
    // created a default Human Warrior — the wrong character with no error
    // (observed live, gate2-ox-1). Fail loudly instead.
    for (const key of ["race", "class"] as const) {
      const v = (request as Record<string, unknown>)[key];
      if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 11)) {
        throw new WrathRequestError(400, {
          ok: false,
          error:
            `invalid_${key}: must be a numeric id 1-11, got ${JSON.stringify(v)} ` +
            `(e.g. race 1 = Human, class 2 = Paladin)`,
        });
      }
    }
    // A session boundary for the event stream: per-session ids (`moveId`,
    // `seq`) restart with the new module session, so correlations issued from
    // here on must never match buffered events of an earlier session. Advanced
    // before the POST so the login handshake events land in the new epoch.
    this.events.advanceEpoch();
    // Account is operator infra, bound like `token`: when the run bound one it
    // is authoritative and placed *after* the spread, so it fills an omitted
    // account and overrides one the model typed (which it should never supply —
    // it is not told the account). Unbound, the request's own account (else the
    // module default) stands, preserving standalone/MCP behavior. This is what
    // closes the RUNNER6→RUNNER cross-account eviction: an omitted-account
    // createSession can no longer default onto a shared account.
    const account = this.#boundAccount ?? request.account;
    // The GM opt-in is the client's, set at connect: a request that carries
    // one of its own (untyped snippet code can) has it struck, never sent.
    const { allowGm: _ignored, ...rest } = request as Omit<CreateSessionRequest, "token">;
    const body: CreateSessionRequest = { token: this.token, ...rest, account, ...this.#gmOptIn() };
    const res = await this.request("POST", "/session", body, sessionResponseSchema);
    this.state.seedSelf({ guid: res.guid, name: res.character });
    // `health` marks our own create block: it always states `maxHealth`, and a
    // health it leaves out reads 0. (`level` does not: the character list seeds it.)
    if (this.state.self.position === undefined && this.state.self.health === undefined) {
      try {
        await this.events.waitFor(() => this.state.self.position !== undefined || this.state.self.health !== undefined, {
          timeout: SESSION_POSITION_WAIT_MS,
          description: "the own position after createSession",
        });
      } catch (e) {
        // Bounded, never a failure of its own: the session is in the world.
        if (!(e instanceof EventTimeoutError)) throw e;
      }
    }
    return res;
  }

  /**
   * Say a line. Plain `say(text)` is POST /action with `action: "say"`, whose
   * language the module picks from the character's team. `type` "party",
   * "yell" or "whisper" (with `to`, the player's name) is the same
   * `CMSG_MESSAGECHAT` a client sends for those, through `raw`, in the
   * language a client speaks by default: Common for an Alliance race, Orcish
   * for a Horde one. Either way the ack only says it was queued — the chat
   * echo (or a `SMSG_NOTIFICATION` rejection, or `SMSG_CHAT_PLAYER_NOT_FOUND`
   * for a whisper to nobody online by that name) is an event, and the server
   * drops a party line from someone in no party without a word.
   */
  say(text: string, options: SayOptions = {}): Promise<ActionResponse> {
    const given = options.type ?? "say";
    const type = canonicalWord(SAY_TYPE_WORDS, given);
    if (type === undefined) {
      throw new TypeError(`say(text, { type }): type must be "say", "party", "yell" or "whisper" (got ${JSON.stringify(given)})`);
    }
    if (type !== "whisper" && options.to !== undefined) {
      throw new TypeError(`say(text, { to }): to is only for type "whisper" (got type ${JSON.stringify(type)})`);
    }
    if (type === "say") {
      return this.request(
        "POST",
        "/action",
        { token: this.token, action: "say", text },
        actionResponseSchema,
      );
    }
    const lang = chatLanguage(this.state);
    const message = String(text);
    if (type === "whisper") {
      const to = String(options.to ?? "").trim();
      if (to.length === 0) throw new TypeError('say(text, { type: "whisper", to }): to is the name of the player to whisper');
      return this.raw("CMSG_MESSAGECHAT", [{ u32: CHAT_MSG_CODE.whisper }, { u32: lang }, { cstring: to }, { cstring: message }]);
    }
    return this.raw("CMSG_MESSAGECHAT", [{ u32: CHAT_MSG_CODE[type] }, { u32: lang }, { cstring: message }]);
  }


  /**
   * POST /action with `action: "move_to"`. Acks "queued and pathing"; the
   * outcome is a `WB_MOVE_RESULT` event. Prefer `moveTo`, which waits for it —
   * but this is the call for a walk longer than the caller's own time budget:
   * dispatch here, then watch `WB_MOVE_RESULT` (or `state.self.position`).
   *
   * Takes the same targets `moveTo` does: a point, a unit, or a guid. The
   * refusals `moveTo` answers before sending anything are answered here the
   * same way, as values: a target that resolves to no position is
   * `{ ok: false, status: "unknown_target", hint }`, and a corpse is
   * `{ ok: false, status: "dead", hint }` (a rejection here once surfaced in a
   * background routine as the sandbox's fatal-error line).
   *
   * A walk that was dispatched acks with its route's `pathLength` (yards),
   * and with a `hint` when that route is far longer than the straight line
   * (`longRouteNote`): a portal 30y away across a cliff can be a 600y walk.
   */
  moveToAsync(target: MoveTarget, options: { force?: boolean; fly?: boolean } = {}): Promise<MoveToAsyncResponse> {
    const resolved = resolveMoveTarget(target, this.state, "moveTo");
    if ("unknown" in resolved) {
      this.noteActionHint("moveToAsync", "unknown_target", resolved.unknown);
      return Promise.resolve({ ok: false, status: "unknown_target", hint: resolved.unknown });
    }
    if (this.isCorpse()) {
      this.noteActionHint("moveToAsync", "dead", DEAD_MOVE_HINT, undefined, BY_DEATH);
      return Promise.resolve({ ok: false, status: "dead", hint: DEAD_MOVE_HINT });
    }
    // The raw tier: no fall estimate stands in for the caller. A `drop`
    // arrives as the event it is, and `force` is the caller's own word.
    const epoch = this.events.epoch;
    const from = this.state.self.position?.value;
    // Taken on the caller's own path: the verdict and the long-route note are
    // tallied from promise callbacks, where no caller is on the stack.
    const origin = this.originOf?.();
    // A refusal at planning (`too_far`, `drop`, …) can land before the ack
    // resolves, in the same millisecond: latched from before the POST, so the
    // reply can carry it instead of an ok that the event contradicts.
    const early = new Map<number, MoveResultData>();
    const offEarly = this.events.on("WB_MOVE_RESULT", (e) => {
      if (isDecodeError(e.data) || this.events.epoch !== epoch) return;
      const d = e.data as MoveResultData;
      if (!early.has(d.moveId)) early.set(d.moveId, d);
    });
    return this.postMoveTo(resolved.point, resolved.guid, options.force === true, options.fly === true)
      .then(async ({ ack, etaMs }): Promise<MoveToAsyncResponse> => {
        this.watchAsyncMove(ack.moveId, resolved.point, epoch, origin);
        // The ack and the event travel on different sockets, so the refusal
        // can also land just after the ack. An ack with no route length is
        // a move the module did not dispatch (PROTOCOL.md: a refusal at
        // planning, or `too_far`) — or an older module's — so only that ack
        // waits, briefly, for its verdict.
        let verdict = early.get(ack.moveId);
        if (verdict === undefined && ack.pathLength === undefined) {
          try {
            const event = await this.waitEvent(
              (e) => isEvent(e, "WB_MOVE_RESULT") && !isDecodeError(e.data) && (e.data as MoveResultData).moveId === ack.moveId,
              { timeout: ASYNC_MOVE_VERDICT_MS, epoch, description: `the refusal for moveToAsync moveId ${ack.moveId}` },
            );
            verdict = event.data as MoveResultData;
          } catch (e) {
            if (!(e instanceof EventTimeoutError)) throw e;
          }
        }
        if (verdict !== undefined && !ASYNC_MOVE_UNREPORTED.has(status_(verdict))) {
          const status = status_(verdict);
          const hint = this.asyncMoveRecipe(status, resolved.point, verdict);
          const r = verdict.reachedPos;
          return {
            ok: false,
            action: ack.action,
            moveId: ack.moveId,
            status,
            ...(r !== undefined ? { reachedPos: { x: r.x, y: r.y, z: r.z } } : {}),
            ...(verdict.door !== undefined ? { door: moveDoor(verdict.door) } : {}),
            ...(verdict.swimming === true ? { swimming: true as const } : {}),
            ...(hint !== undefined ? { hint } : {}),
          };
        }
        const note =
          from === undefined || ack.pathLength === undefined
            ? undefined
            : longRouteNote(resolved.point, distance2d(from, resolved.point), ack.pathLength, etaMs);
        if (note === undefined) return ack;
        // Also to the harness block, so a dropped ack still tells the model
        // (operator, 2026-10-20): once per dispatch. A note on a move that
        // went ahead, never a refusal (operator, 2026-11-18).
        this.tallyActionHint(origin, "moveToAsync", "long_route", note, resolved.point, A_NOTE);
        return { ...ack, hint: note };
      })
      .finally(offEarly);
  }

  /**
   * Tally a `moveToAsync` refusal or other non-arrival (not `superseded` or
   * `stopped`: see `ASYNC_MOVE_UNREPORTED`), so the hint reaches
   * the model on its next tool result the way a background `moveTo`'s does:
   * the ack said only that the move was queued, and a move refused at
   * planning (`too_far`, `drop`) never starts. Matched on the moveId within
   * the session epoch, buffered events included (an immediate refusal can
   * land before the ack); unwatched after the verdict or `moveTo`'s own
   * default wait.
   */
  private watchAsyncMove(moveId: number, point: AimedPoint, epoch: number, origin: number | undefined): void {
    this.events
      .waitFor(
        (e) => isEvent(e, "WB_MOVE_RESULT") && !isDecodeError(e.data) && (e.data as MoveResultData).moveId === moveId,
        { timeout: DEFAULT_MOVE_TIMEOUT_MS, epoch, description: `the WB_MOVE_RESULT for moveToAsync moveId ${moveId}` },
      )
      .then((event) => {
        const data = event.data as MoveResultData;
        const status = status_(data);
        if (ASYNC_MOVE_UNREPORTED.has(status)) return;
        const cls = this.movedDied(status) ? BY_DEATH : undefined;
        this.tallyActionHint(origin, "moveToAsync", status, this.asyncMoveRecipe(status, point, data), point, cls);
      })
      .catch(() => {});
  }

  /** `moveRecipe` for a `moveToAsync` verdict: a ghost's fall also says a ghost takes no fall damage. */
  private asyncMoveRecipe(status: string, point: AimedPoint, data: MoveResultData): string | undefined {
    const recipe = this.moveRecipe(status, point, data);
    // Only a fall: a climb (dz > 0) and a step underground (surfaceZ)
    // are refused forced or not, so fall damage says nothing about them.
    const fall = data.dz !== undefined && data.dz < 0 && data.surfaceZ === undefined;
    if (status === "drop" && fall && this.state.self.ghost?.value === true && recipe !== undefined) {
      return `${recipe} A ghost takes no fall damage.`;
    }
    return recipe;
  }

  /**
   * The per-status recipe for a move verdict that did not arrive, shared by
   * `moveTo` and `moveToAsync`. An `interrupted` move whose verdict found the
   * character dead (the server's health-0 update precedes the result in the
   * same tick) says so instead of listing the possible causes.
   */
  private moveRecipe(status: string, point: AimedPoint, data: MoveResultData, judged?: DropJudgement): string | undefined {
    if (this.movedDied(status)) return MOVE_DIED_HINT;
    // A point the caller's own object put on another map: the module measured
    // it against where the character stands on this one, and that distance
    // means nothing, so the refusal names none.
    const here = this.state.self.position?.value.map;
    if (status === "too_far" && point.map !== undefined && here !== undefined && point.map !== here) {
      return `(${fmtXY(point)}): ${MOVE_REACH_SENTENCE}`;
    }
    // A shut door: the door named, and neither the flight note nor the
    // unstuck() pointer, which are for a route that does not exist; nor does
    // it open or end a stretch of those refusals.
    if (status === "path_incomplete" && data.door !== undefined) {
      const g = data.door.guid;
      return doorHint(point, data, this.state.nearby.get(g)?.name?.value, doorOpensSentence(this.state, g, this.knownLocks.get(guidKey(g))));
    }
    // A swim line the module refused: the line's hint, with neither the
    // flight note nor the unstuck() pointer, since open water is not ground a
    // character is stranded on; nor does it open or end a stretch of those
    // refusals.
    if (status === "path_incomplete" && data.swim === true) return swimLineHint(point, data);
    const recipe =
      (status === "target_off_mesh" ? transportDockHint(this.state, point) : undefined) ??
      (status === "drop" && judged !== undefined ? dropRefusalHint(point, data, judged) : undefined) ??
      MOVE_HINTS[status]?.(point, data);
    // A ground refusal for a character that can fly: the flight is the
    // caller's to ask for, never taken on its own (operator decision).
    const noGround = GROUND_REFUSALS.has(status);
    if (recipe === undefined) return undefined;
    const fly =
      noGround && data.flight !== true && this.state.self.canFly?.value === true
        ? " You can fly here (state.self.canFly): moveTo(p, { fly: true }) flies a straight line to the point."
        : "";
    // The two refusals a stranded character meets at every turn, a route
    // that ends and a step that cannot be climbed, name the client's own way
    // out (operator decision, 2026-11-12). Last, after the flight a flyer
    // has, so the harness block's cut takes it first.
    const stranded = status === "path_incomplete";
    return `${recipe}${fly}${stranded && this.opensUnstuckStretch(data.moveId) ? ` ${UNSTUCK_POINTER}` : ""}`;
  }

  /**
   * Whether this stranded refusal is the first of its stretch, the one that
   * names unstuck(): true when no stretch is open (which opens one) and for
   * the refusal that opened it, whose recipe a `moveToAsync` builds twice.
   */
  private opensUnstuckStretch(moveId: number): boolean {
    const open = this.unstuckNamedFor;
    if (open !== undefined && open.epoch === this.events.epoch) return open.moveId === moveId;
    this.unstuckNamedFor = { moveId, epoch: this.events.epoch };
    return true;
  }

  /**
   * Dead and not released: own health observed at 0 without the ghost flag.
   * A body cannot move, attack or cast; a released ghost can walk. Unobserved
   * health is never read as dead.
   */
  private isCorpse(): boolean {
    return this.state.self.dead && this.state.self.ghost?.value !== true;
  }

  /**
   * Whether a move verdict is the character's death: `interrupted` with the
   * character a corpse, which the server's health-0 update, sent before the
   * result, makes certain. What picks `MOVE_DIED_HINT` and classes the tally.
   */
  private movedDied(status: string): boolean {
    return status === "interrupted" && this.isCorpse();
  }

  /**
   * The `move_to` POST itself; `guid` is the planning hint `resolveMoveTarget`
   * attaches to unit targets. The ack's `etaMs` (a module that acks after
   * planning) is lifted off here, as `liftMoveEta` lifts it off the move
   * events: it is the SDK's own input to a note, never a field a caller reads.
   */
  private async postMoveTo(
    point: MovePoint,
    guid?: string,
    force = false,
    fly = false,
  ): Promise<{ ack: MoveToResponse; etaMs: number | undefined }> {
    // Any dispatch supersedes a remembered refusal, whichever call made it:
    // what comes back is the verdict now.
    this.lastMoveRejection = null;
    if (this.ownMove !== undefined && this.ownMove.epoch !== this.events.epoch) this.lastMoveVerdictId = 0;
    const sent = { sentAt: Date.now(), moveId: undefined as number | undefined, epoch: this.events.epoch };
    this.ownMove = sent;
    const ack = await this.request(
      "POST",
      "/action",
      {
        token: this.token,
        action: "move_to",
        x: point.x,
        y: point.y,
        z: point.z,
        ...(guid !== undefined ? { guid } : {}),
        ...(force ? { force: true } : {}),
        ...(fly ? { fly: true } : {}),
      },
      moveToResponseSchema,
    ).catch((err: unknown) => {
      // Refused before anything moved: no walk of ours.
      if (this.ownMove === sent) this.ownMove = undefined;
      throw err;
    });
    sent.moveId = ack.moveId;
    if (this.unmovedIds.has(ack.moveId) && this.ownMove === sent) this.ownMove = undefined;
    const raw = ack as Record<string, unknown>;
    const eta = raw.etaMs;
    delete raw.etaMs;
    return { ack, etaMs: typeof eta === "number" && Number.isFinite(eta) && eta > 0 ? eta : undefined };
  }

  /**
   * POST /action with `action: "stop"`. Returns as soon as the module has
   * queued the `MSG_MOVE_STOP` — it does not wait for the character to halt.
   * The in-flight `moveTo` is what resolves, with `status: "stopped"`, and its
   * result carries where the character actually came to rest.
   */
  stop(): Promise<ActionResponse> {
    return this.request(
      "POST",
      "/action",
      { token: this.token, action: "stop" },
      actionResponseSchema,
    );
  }

  /**
   * POST /action with `action: "face"` — turn in place.
   *
   * Takes either an absolute orientation in radians (0 = east/+x,
   * counter-clockwise) or a point to turn toward; the module resolves a point
   * into an orientation and echoes the one it used. Rejects with
   * `WrathRequestError` code `moving` while a move is running, nothing sent:
   * the walk runs forward, a client running forward travels where it faces,
   * and a facing held off the walk's course is what no client sends — stop
   * first, or supersede with `moveTo`. Rejects with code `stunned` while the
   * character (or the unit it controls) is stunned, nothing sent: a stunned
   * client cannot turn. A root does not stop a turn.
   *
   * Unlike the calls that take a target, it takes no guid or name: facing a
   * unit is facing its position, `face({ x: unit.x, y: unit.y })`. A string
   * is refused here with that sentence and nothing sent (the operator kept
   * the signature and asked for the docs and the error to say how, 2026-10-05,
   * after runs passed a guid and lost the call).
   */
  face(orientationOrPoint: number | { x: number; y: number }): Promise<FaceResponse> {
    if (typeof orientationOrPoint === "string") {
      return Promise.reject(
        new TypeError(
          `face(${JSON.stringify(orientationOrPoint)}): ${FACE_TAKES} Nothing was sent.`,
        ),
      );
    }
    const body =
      typeof orientationOrPoint === "number"
        ? { token: this.token, action: "face", orientation: orientationOrPoint }
        : { token: this.token, action: "face", x: orientationOrPoint.x, y: orientationOrPoint.y };
    return this.request("POST", "/action", body, faceResponseSchema);
  }

  /**
   * Jump, as the client's jump key does: in place, or `{ forward: true }` at
   * the run speed along the facing (turn first with `face`). The module sends
   * `MSG_MOVE_JUMP` and flies the arc a client's physics fly, and the server
   * takes the landing as it takes any fall. Waits for the landing and
   * returns where the body came down. A jump rises about 1.6 yards, so it
   * does not clear a step `moveTo` refuses as a climb (`path_incomplete`
   * with a positive `dz`, over 2 yards).
   */
  async jump(options: JumpOptions = {}): Promise<JumpResult> {
    const forward = options.forward === true;
    const epoch = this.events.epoch;
    const sinceSeq = this.state.lastSeq;
    const wasCorpse = this.isCorpse();
    let ack: ActionResponse;
    try {
      ack = await this.action({ action: "jump", ...(forward ? { forward: true } : {}) });
    } catch (e) {
      if (!(e instanceof WrathRequestError) || JUMP_REFUSALS[e.code] === undefined) throw e;
      const hint = JUMP_REFUSALS[e.code] as string;
      this.noteActionHint("jump", e.code, hint);
      return { ok: false, status: e.code, hint };
    }
    // The ack's `etaMs` is the arc's own time to its landing; none means the
    // module found no ground under the arc (a fall into the void, which the
    // server ends: Player death under the map's floor, a ghost sent to its
    // graveyard), so the wait is the arc's whole span.
    const eta = (ack as Record<string, unknown>).etaMs;
    const timeout =
      options.timeout ??
      (typeof eta === "number" && Number.isFinite(eta) && eta >= 0 ? Math.max(JUMP_WAIT_MS, eta + JUMP_LANDING_SLACK_MS) : JUMP_NO_LANDING_WAIT_MS);
    const self = this.state.self.guid;
    const died = (): boolean => !wasCorpse && this.isCorpse();
    let ended: StreamEvent | undefined;
    try {
      // What the client observes end the jump: its landing, its own death,
      // or a port that put it elsewhere, whichever comes first.
      ended = await this.waitEvent(
        (e) =>
          e.seq > sinceSeq &&
          ((isEvent(e, "WB_SELF_MOVE") && !isDecodeError(e.data) && (e.data as SelfMoveData).cause === "jump") ||
            isOwnPort(e, self) ||
            died()),
        { timeout, epoch, description: "the landing of the jump (WB_SELF_MOVE cause jump), a death or a port" },
      );
    } catch (e) {
      if (!(e instanceof EventTimeoutError)) throw e;
    }
    if (ended !== undefined && isOwnPort(ended, self)) {
      const to = this.state.self.position?.value;
      if (to !== undefined) {
        const far = isEvent(ended, "SMSG_NEW_WORLD") ? ` on map ${to.map}` : "";
        const hint = `a teleport took the character to (${fmtXY(to)})${far}; state.self.position already reflects it.`;
        this.noteActionHint("jump", "teleported", hint);
        return { ok: false, status: "teleported", position: to, hint };
      }
    }
    if (died()) {
      this.noteActionHint("jump", "interrupted", MOVE_DIED_HINT, undefined, BY_DEATH);
      return { ok: false, status: "interrupted", hint: MOVE_DIED_HINT };
    }
    if (ended === undefined || !isEvent(ended, "WB_SELF_MOVE")) {
      const hint = "no landing was reported for the jump; read state.self.position before jumping again";
      this.noteActionHint("jump", "unconfirmed", hint);
      return { ok: false, status: "unconfirmed", hint };
    }
    const landed = ended;
    const d = landed.data as SelfMoveData;
    // The module reports the landing as it queues MSG_MOVE_FALL_LAND, before
    // the server charges the fall on its next tick: a landing far enough
    // down to hurt waits a moment for the server's word on the character.
    const fell = (d.fromZ ?? d.pos.z) + JUMP_RISE_YARDS - d.pos.z;
    if (d.opcode !== "MSG_MOVE_START_SWIM" && fell >= FALL_MIN_DAMAGE_DIST && !died()) {
      await this.waitEvent((e) => e.seq > landed.seq && died(), { timeout: JUMP_FALL_CHARGE_MS, epoch, description: "the server's charge of the jump's fall" }).catch(
        (e: unknown) => {
          if (!(e instanceof EventTimeoutError)) throw e;
        },
      );
    }
    if (died()) {
      this.noteActionHint("jump", "interrupted", MOVE_DIED_HINT, undefined, BY_DEATH);
      return { ok: false, status: "interrupted", hint: MOVE_DIED_HINT };
    }
    return {
      ok: true,
      status: "landed",
      position: { x: d.pos.x, y: d.pos.y, z: d.pos.z, o: d.pos.o },
      fromZ: d.fromZ ?? d.pos.z,
      ...(d.opcode === "MSG_MOVE_START_SWIM" ? { swimming: true as const } : {}),
    };
  }

  // ------------------------------------- quest/combat actions (one per opcode)
  //
  // Thin by design: each is exactly one row of PROTOCOL.md's single-opcode
  // table, and each acks "queued". Everything the *game* then decides — a cast
  // failure, a gossip menu, a loot window, an inventory error — arrives as an
  // event, never as a return value here. The composed helpers below are the
  // ones that wait for a verdict.

  /** `CMSG_SET_SELECTION`. What the client shows as the current target. */
  setTarget(target: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "setTarget(guid)", (guid) => this.select(guid));
  }

  /** `set_target`, remembered for `isSelected`. */
  private async select(guid: string): Promise<ActionResponse> {
    this.ownSelection = undefined;
    const sent = { guid, seq: this.state.lastSeq, epoch: this.events.epoch };
    const ack = await this.action({ action: "set_target", guid });
    this.ownSelection = sent;
    return ack;
  }

  /**
   * Whether `guid` is the selection this client last sent, and the server has
   * not said otherwise since. The cache alone does not say so: a selection
   * just sent has not come back yet.
   */
  private isSelected(guid: string): boolean {
    const own = this.ownSelection;
    if (own === undefined || own.guid !== guid || own.epoch !== this.events.epoch) return false;
    const seen = this.state.self.targetGuid;
    return seen === undefined || seen.seq <= own.seq || seen.value === guid;
  }

  /** `CMSG_SET_SELECTION` with guid 0. */
  clearTarget(): Promise<ActionResponse> {
    this.ownSelection = undefined;
    return this.action({ action: "clear_target" });
  }

  /**
   * `CMSG_ATTACKSWING` — start melee auto-attack. The server swings while the
   * character is in range *and facing the victim*; see `killTarget` for why
   * that second condition needs help here.
   *
   * A client attacks what it has selected, so the target is selected first
   * (`CMSG_SET_SELECTION`) when it is not already: the server aims a cast
   * with no target by the selection.
   */
  attackStart(target: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "attackStart(guid)", async (guid) => {
      if (!this.isSelected(guid)) await this.select(guid);
      return await this.swing(guid);
    });
  }

  /**
   * The swing alone, for `killTarget`: it selected its target when it began,
   * and starting the swing again mid-fight takes no other selection away.
   */
  private swing(guid: string): Promise<ActionResponse> {
    return this.action({ action: "attack_start", guid });
  }

  /** `CMSG_ATTACKSTOP`. */
  attackStop(): Promise<ActionResponse> {
    return this.action({ action: "attack_stop" });
  }

  /**
   * `CMSG_CAST_SPELL`. With no target guid the server takes the selected
   * target if the spell can be cast on it, else the caster for most friendly
   * spells (`Spell::InitExplicitTargets`). Acks the
   * dispatch only: the outcome is `SMSG_SPELL_GO`, or `SMSG_CAST_FAILED` /
   * `SMSG_SPELL_FAILURE` with `reason`. A failure is also tallied as a
   * harness hint (`castSpell <reason>`, naming the spell and the target), so
   * it reaches the model whether a snippet or a background routine cast it.
   * `options` aims it at an item or a point on the ground instead
   * (`CastTargetOptions`). A `targetPoint` that names no point (no z, a unit
   * out of view) is answered `{ ok: false, status: "unknown_target", hint }`
   * with nothing sent.
   *
   * A cast at a door or button (a rogue's Pick Lock, an Opening) is waited
   * out instead (`castAtDoor`): it resolves when the cast has ended, with
   * the object's state after it (`open`, `note`), or `cast_failed` with the
   * interrupt or refusal that ended it. Moving cancels such a cast, and the
   * door it opens closes again on its own.
   */
  castSpell(
    spellId: number,
    targetGuid?: GuidOrUnit,
    options: CastTargetOptions = {},
  ): Promise<WithResolved<(ActionResponse & OpenedFields) | CastPointRefusal | OpeningCastFailed>> {
    const aim = this.castAim(options, "castSpell");
    if ("refusal" in aim) return Promise.resolve(aim.refusal);
    const run = (guid: string | undefined) =>
      (guid !== undefined && this.isDoorOrButton(guid) ? this.castAtDoor(spellId, guid, aim) : this.trackedCast(spellId, guid, aim)).then(
        (out) => withResolved(aim, out),
      );
    if (targetGuid === undefined) return run(undefined);
    return this.byName(targetGuid, "castSpell(spellId, targetGuid)", run);
  }

  /**
   * A cast's item and ground targets, resolved where the caller stands: an
   * item that names nothing throws before anything is sent, and a point that
   * names none comes back as the refusal to answer with (tallied as a hint).
   */
  private castAim(options: CastTargetOptions, method: string): CastAim | { readonly refusal: CastPointRefusal } {
    const aim: CastAim = {};
    if (options.targetItem !== undefined) {
      const item = resolveItemTarget(this.state, options.targetItem, `${method}(..., { targetItem })`);
      aim.targetItem = { guid: item.guid, label: item.label };
      if (item.resolved !== undefined) aim.resolved = item.resolved;
    }
    if (options.targetPoint !== undefined) {
      const point = resolveCastPoint(this.state, options.targetPoint, `${method}(..., { targetPoint })`);
      if ("unknown" in point) {
        this.noteActionHint(method, "unknown_target", point.unknown);
        return { refusal: { ok: false, status: "unknown_target", hint: point.unknown } };
      }
      aim.targetPoint = point;
    }
    return aim;
  }

  /**
   * `castSpell` at a door or button: the cast sent as any other (`trackedCast`,
   * its refusals included) and waited out (`openingCastEnd`), the answer and
   * its hint the call's own rather than the verdict watch's.
   */
  private async castAtDoor(spellId: number, guid: string, aim: CastAim): Promise<(ActionResponse & OpenedFields) | OpeningCastFailed> {
    const sinceSeq = this.events.recent(1)[0]?.seq;
    const sentAt = Date.now();
    const ack = await this.trackedCast(spellId, guid, aim, false);
    const end = await this.openingCastEnd(spellId, guid, sinceSeq);
    const spell = this.state.bookSpell(spellId)?.name;
    const out = this.openingAnswer("castSpell", ack, end, spell === undefined ? `spell ${spellId}` : `${spell} (${spellId})`, spellId, guid, sentAt);
    // No item was used, so no item refusal is heard (`openingCastEnd`).
    return out as (ActionResponse & OpenedFields) | OpeningCastFailed;
  }

  /** Whether the state cache knows `guid` as a door or a button. */
  private isDoorOrButton(guid: string): boolean {
    const key = guidKey(guid);
    if (this.state.nearby.get(key)?.objectType?.value !== "gameObject") return false;
    return this.state.units({ type: "gameObject" }).some((u) => u.guid === key && (u.goType === "door" || u.goType === "button"));
  }

  /**
   * How a cast at a door or button ended, read as `unstuck` reads Stuck's:
   * the server's first word on it (the start, the go, or a refusal), then,
   * after a start, its end within the cast time; after the go, the object's
   * own state, which the spell's effect changes and every client in range is
   * sent (`DOOR_STATE_MS`). The lock is checked again in that effect, so a
   * refusal can follow the go. With `item`, an inventory refusal of that
   * item is this cast's answer too. Events since `sinceSeq` count: the
   * handler answers in the same tick as the dispatch.
   */
  private async openingCastEnd(spellId: number, guid: string, sinceSeq: number | undefined, item?: string): Promise<OpeningEnd> {
    const self = this.state.self.guid;
    const own = (caster: string): boolean => self === undefined || guidKey(caster) === self;
    const refusal = (e: StreamEvent): boolean => {
      if (isEvent(e, "SMSG_CAST_FAILED")) {
        const d = e.data as CastFailedData;
        return d.spellId === spellId && d.reason !== "dont_report";
      }
      if (isEvent(e, "SMSG_SPELL_FAILURE")) {
        const d = e.data as SpellFailureData;
        return d.spellId === spellId && d.reason !== "dont_report" && own(d.casterGuid);
      }
      return false;
    };
    let from = sinceSeq;
    const word = (e: StreamEvent): boolean => {
      if ((from !== undefined && e.seq <= from) || isDecodeError(e.data)) return false;
      if (isEvent(e, "SMSG_SPELL_START")) return (e.data as SpellStartData).spellId === spellId && own((e.data as SpellStartData).casterGuid);
      if (isEvent(e, "SMSG_SPELL_GO")) return (e.data as SpellGoData).spellId === spellId && own((e.data as SpellGoData).casterGuid);
      if (item !== undefined && isEvent(e, "SMSG_INVENTORY_CHANGE_FAILURE")) return isOwnInventoryFailure(e.data as InventoryChangeFailureData, item);
      return refusal(e);
    };
    const wait = async (ms: number, description: string): Promise<StreamEvent | undefined> => {
      try {
        return await this.waitEvent(word, { timeout: Math.max(1, ms), description });
      } catch (e) {
        if (e instanceof EventTimeoutError) return undefined;
        throw e;
      }
    };
    let castMs = 0;
    let verdict = await wait(CAST_VERDICT_MS, `the server's answer to spell ${spellId} at ${guid}`);
    if (verdict !== undefined && isEvent(verdict, "SMSG_SPELL_START")) {
      castMs = (verdict.data as SpellStartData).castTimeMs;
      from = verdict.seq;
      verdict = await wait(castMs + CAST_VERDICT_MS, `the end of spell ${spellId} at ${guid} (SMSG_SPELL_GO, or its failure)`);
    }
    if (verdict === undefined) return { kind: "silent" };
    if (isEvent(verdict, "SMSG_INVENTORY_CHANGE_FAILURE")) return { kind: "refused", result: (verdict.data as InventoryChangeFailureData).result };
    if (!isEvent(verdict, "SMSG_SPELL_GO")) {
      const d = verdict.data as CastFailedData | SpellFailureData;
      return { kind: "failed", result: d.result, reason: d.reason, castMs };
    }
    const goSeq = verdict.seq;
    const goState = (): number | undefined => this.state.nearby.get(guidKey(guid))?.fields.get("goState")?.value;
    const opened = (): boolean => {
      const st = goState();
      return st !== undefined && st !== GO_STATE_READY;
    };
    if (!opened()) {
      try {
        const after = await this.waitEvent((e) => opened() || (e.seq > goSeq && !isDecodeError(e.data) && refusal(e)), {
          timeout: DOOR_STATE_MS,
          description: `the state of ${guid} after spell ${spellId} went off`,
        });
        if (!opened()) {
          const d = after.data as CastFailedData | SpellFailureData;
          return { kind: "failed", result: d.result, reason: d.reason, castMs };
        }
      } catch (e) {
        if (!(e instanceof EventTimeoutError)) throw e;
      }
    }
    const st = goState();
    return { kind: "went", open: st === undefined ? undefined : st !== GO_STATE_READY };
  }

  /**
   * A cast at a door or button answered from how it ended: the ack with the
   * object's state after it (`open`, `note`), or the failure, its hint noted
   * for `method` as every failed call's is. Silence is the ack alone.
   */
  private openingAnswer<T extends ActionResponse>(
    method: "interact" | "castSpell" | "useItem",
    base: T,
    end: OpeningEnd,
    what: string,
    spellId: number,
    guid: string,
    sentAt: number,
  ): (T & OpenedFields) | OpeningCastFailed | { readonly ok: false; readonly status: "refused"; readonly result: number; readonly hint: string } {
    const door = objectLabel(this.state, guid);
    if (end.kind === "silent") return base;
    if (end.kind === "refused") {
      const hint = `${what} was not used: ${inventoryResultText(end.result) ?? `inventory error ${end.result}`}`;
      this.noteActionHint(method, "refused", hint);
      return { ok: false, status: "refused", result: end.result, hint };
    }
    if (end.kind === "failed") {
      const hint = openingFailedHint(what, door, end.reason, end.result, this.ownMoveSince(sentAt), end.castMs);
      this.noteActionHint(method, method === "castSpell" ? (end.reason ?? `code_${end.result}`) : "cast_failed", hint);
      return { ok: false, status: "cast_failed", spellId, result: end.result, reason: end.reason, hint };
    }
    if (end.open === undefined) return base;
    const shuts = doorAutoCloseMs(this.state, guid);
    const note = end.open ? doorOpenNote(door, shuts, this.inParty()) : `the cast went off, but ${door} still shows closed`;
    return { ...base, open: end.open, note, ...(shuts !== undefined ? { autoCloseMs: shuts } : {}) };
  }

  /** Whether the character is in a party with anyone else (`state.group()`). */
  private inParty(): boolean {
    return (this.state.group()?.members.length ?? 0) > 0;
  }

  /**
   * A door's or a button's state as the cache holds it before a use: its
   * `goState` (`GAMEOBJECT_BYTES_1`) and whether `GO_FLAG_IN_USE` is on its
   * flags, which the core sets while a use holds it (`SwitchDoorOrButton`).
   * Undefined for anything else, or a state not yet seen.
   */
  private doorOrButtonState(guid: string): { readonly button: boolean; readonly goState: number; readonly held: boolean } | undefined {
    const key = guidKey(guid);
    const row = this.state.units({ type: "gameObject" }).find((u) => u.guid === key && (u.goType === "door" || u.goType === "button"));
    const fields = this.state.nearby.get(key)?.fields;
    const goState = fields?.get("goState")?.value;
    if (row === undefined || goState === undefined) return undefined;
    return { button: row.goType === "button", goState, held: ((fields?.get("goFlags")?.value ?? 0) & GO_FLAG_IN_USE) !== 0 };
  }

  /**
   * A plain use of a door or a button answered with how it stands after it,
   * as every client in range is sent its state: the use toggles one at rest
   * (`GameObject::UseDoorOrButton`), shut to open or open to shut, until its
   * auto-close time puts it back, and changes nothing on one a use already
   * holds. One the cache already holds open and in use is answered at once;
   * otherwise the change is waited for up to `DOOR_STATE_MS`, and none is
   * that.
   */
  private async doorAfterUse<T extends ActionResponse>(
    ack: T,
    guid: string,
    before: { readonly button: boolean; readonly goState: number; readonly held: boolean },
  ): Promise<T & OpenedFields> {
    const now = (): number | undefined => this.state.nearby.get(guidKey(guid))?.fields.get("goState")?.value;
    const wasOpen = before.goState !== GO_STATE_READY;
    const heldOpen = wasOpen && before.held;
    if (!heldOpen) {
      try {
        await this.waitForState(() => (now() !== before.goState ? true : undefined), DOOR_STATE_MS, `the state of ${guid} after its use`);
      } catch (e) {
        if (!(e instanceof EventTimeoutError)) throw e;
      }
    }
    const after = now();
    if (after === undefined) return ack;
    const label = objectLabel(this.state, guid);
    const shuts = doorAutoCloseMs(this.state, guid);
    const open = after !== GO_STATE_READY;
    const note = before.button
      ? buttonUseNote(label, wasOpen, open, heldOpen, shuts)
      : doorUseNote(label, wasOpen, open, heldOpen, shuts, this.inParty());
    return { ...ack, open, note, ...(shuts !== undefined ? { autoCloseMs: shuts } : {}) };
  }

  /** The lock a `409 locked` body names, remembered for `guid` (`knownLocks`) with the object's locked flag as it stands. */
  private noteLock(guid: string, body: ErrorBody): LockNeeds {
    const lock = lockNeedsOf(body);
    const flags = this.state.nearby.get(guidKey(guid))?.fields.get("goFlags")?.value ?? 0;
    this.knownLocks.set(guidKey(guid), { lock, flagged: (flags & GO_FLAG_LOCKED) !== 0 });
    return lock;
  }

  /**
   * The `cast_spell` POST, watched for the server's verdict (`castVerdict`)
   * unless `watch` is false, for a caller that reads the verdict itself.
   */
  private async trackedCast(spellId: number, targetGuid: string | undefined, aim: CastAim = {}, watch = true): Promise<ActionResponse> {
    // The two casts the cache can tell will never go off, refused with
    // nothing sent: a dead caster (a body or a ghost; the core answers
    // caster_dead), save Stuck, which may be cast dead (`STUCK_SPELL`), and a
    // spell the spellbook does not hold, which the core
    // drops without a word (`HandleCastSpellOpcode`: `!HasActiveSpell`) —
    // unless the target is a game object, whose lock may take a spell the
    // book lacks, or the character drives another unit (a vehicle, a charm),
    // whose spells the core does not check against it. The spellbook is read
    // only once login has served it.
    const refusal = this.castRefusal(spellId, targetGuid);
    if (refusal !== undefined) {
      this.noteActionHint("castSpell", refusal.status, refusal.hint, undefined, refusal.status === "dead" ? BY_DEATH : undefined);
      throw new Error(`castSpell ${refusal.status}: ${refusal.hint}`);
    }
    // Registered before the dispatch: the handler answers in the same world
    // tick, often before the ack (see `useItemVerdict`).
    const cast: PendingCast = {
      spellId,
      targetGuid,
      ...(aim.targetItem === undefined ? {} : { targetItem: aim.targetItem }),
      ...(aim.targetPoint === undefined ? {} : { targetPoint: aim.targetPoint }),
      sinceSeq: this.events.recent(1)[0]?.seq,
      sentAt: Date.now(),
      expiresAt: Date.now() + CAST_VERDICT_MS,
      origin: this.originOf?.(),
    };
    // Ahead of the cast, whose refusal names the reagents short: the server
    // answers a session's packets in order, so the names are in the cache by
    // the time it is told, and nothing waits for them.
    const unnamed = this.state.unnamedRecipeItems(spellId);
    if (unnamed.length > 0) await Promise.all(unnamed.map((id) => this.askItemName(id)));
    if (watch) this.pendingCasts.set(spellId, cast);
    try {
      return await this.dispatchCast(spellId, targetGuid, aim);
    } catch (err) {
      if (this.pendingCasts.get(spellId) === cast) this.pendingCasts.delete(spellId);
      // An open-hand Opening spell at an object flagged locked: refused by
      // the module, nothing sent, and said as castSpell's other refusals are.
      if (err instanceof WrathRequestError && err.code === "locked" && targetGuid !== undefined) {
        const lock = this.noteLock(targetGuid, err.body);
        const usesKey = carriedKey(this.state, lock.keys) === undefined
          ? undefined
          : `${this.isChest(targetGuid) ? "lootCorpse" : "interact"}("${targetGuid}")`;
        const hint = lockedHint(this.state, targetGuid, lock, usesKey);
        this.noteActionHint("castSpell", "locked", hint);
        throw new Error(`castSpell locked: ${hint}`);
      }
      throw err;
    }
  }

  /** Items asked after and not yet answered, and when: each is asked for once in `ITEM_ASK_AGAIN_MS`. */
  private readonly askedItems = new Map<number, number>();

  /** The client's own query for an item it has not cached. A failure is dropped: the id stands in for the name. */
  private async askItemName(itemId: number): Promise<void> {
    const now = Date.now();
    if (now - (this.askedItems.get(itemId) ?? -Infinity) < ITEM_ASK_AGAIN_MS) return;
    this.askedItems.set(itemId, now);
    await this.raw("CMSG_ITEM_QUERY_SINGLE", [{ u32: itemId }]).catch(() => {});
  }

  /**
   * Ask for the names a `state.spell()` read left out, a few at a time: past
   * `ITEM_ASKS_OPEN` unanswered the rest are left for a later read, so a
   * program that walks a crafter's whole book does not send a query for each
   * of its thousand items.
   */
  private askForNames(itemIds: readonly number[]): void {
    const now = Date.now();
    for (const [id, at] of this.askedItems) if (this.state.items.has(id) || now - at >= ITEM_ASK_AGAIN_MS) this.askedItems.delete(id);
    for (const id of itemIds) {
      if (this.askedItems.size >= ITEM_ASKS_OPEN) return;
      void this.askItemName(id);
    }
  }

  /** Why a `castSpell` cannot go off, from what the cache holds; undefined when nothing says so. */
  private castRefusal(spellId: number, targetGuid: string | undefined): { status: string; hint: string } | undefined {
    const ghost = this.state.self.ghost?.value === true;
    if ((ghost || this.isCorpse()) && spellId !== STUCK_SPELL) {
      return {
        status: "dead",
        hint: ghost
          ? "you are a ghost and can cast only Stuck (spell 7355, what unstuck() sends); nothing was sent. " +
            "Get back to life first (reclaimCorpse, or a Spirit Healer)."
          : "you are dead and can cast only Stuck (spell 7355, what unstuck() sends); nothing was sent. " +
            "sdk.repop() releases your spirit.",
      };
    }
    const book = this.state.spells();
    const atObject = targetGuid !== undefined && this.state.nearby.get(guidKey(targetGuid))?.objectType?.value === "gameObject";
    // Driving a vehicle or a charmed unit, the core casts as that unit and
    // never asks our spellbook: the unit's UNIT_FIELD_CHARMEDBY names us.
    const self = this.state.self.guid;
    const driving = self !== undefined && [...this.state.nearby.values()].some((o) => o.charmedByGuid?.value === self);
    if (book.length > 0 && this.state.bookSpell(spellId) === undefined && !atObject && !driving) {
      // Another rank of it may be what the book holds: the core keeps only
      // the highest rank of most spells active (Player::addSpell), and only
      // active ranks are served. Said, never cast in its place.
      const held = this.state.heldRanksOf(spellId);
      const rank = held.length === 0 ? "" : ` ${held[0]!.name} is in your spellbook as ${held.map((s) => s.spellId).join(" or ")}.`;
      return {
        status: "not_known",
        hint:
          `spell ${spellId} is not in your spellbook (state.spells()), and the server ignores a spell you do not know ` +
          `without a word; nothing was sent. Cast one of the ids state.spells() lists.${rank}`,
      };
    }
    return undefined;
  }

  /** The bare `cast_spell` POST, for helpers that read the verdict themselves (`openChest`). */
  private dispatchCast(spellId: number, targetGuid: string | undefined, aim: CastAim = {}): Promise<ActionResponse> {
    return targetGuid === undefined
      ? this.action({ action: "cast_spell", spellId, ...aimFields(aim) })
      : this.action({ action: "cast_spell", spellId, targetGuid, ...aimFields(aim) });
  }

  /** The last item refusal heard: a craft with no room is told by it alone (`castVerdict`). */
  private lastItemRefusal: { result: number; ts: number } | undefined;

  /**
   * A gathering cast that landed on a node no longer in view: the server lets
   * the cast run out and says nothing, where a client had no node to click.
   */
  private noteGoneNode(cast: PendingCast): void {
    if (cast.targetGuid === undefined || this.state.nearby.has(guidKey(cast.targetGuid))) return;
    if (!Object.values(GATHER_SPELLS).some((ids) => ids.includes(cast.spellId))) return;
    this.tallyActionHint(
      cast.origin,
      "castSpell",
      "node_gone",
      castFailedHint(this.state, cast, "node_gone", "node_gone", undefined, "it is no longer there (gathered already, by you or another), so the cast gave nothing"),
    );
  }

  /**
   * Fold the server's answer to a `castSpell` into the hint tally. A cast
   * starting extends the watch by its cast time, so an interrupt mid-cast is
   * still this cast's; `SMSG_SPELL_GO` ends it. `SMSG_CAST_FAILED` names no
   * caster (it goes to the caster alone) and is matched by spell id;
   * `dont_report` is the server's own silent cancel (a repop sends a burst of
   * them) and is not a refusal a client shows.
   */
  private castVerdict(event: StreamEvent): void {
    // The angler's two errors name no spell and come outside any cast watch.
    if (isEvent(event, "SMSG_FISH_NOT_HOOKED")) {
      this.tallyActionHint(undefined, "interact", "not_hooked", FISH_NOT_HOOKED_HINT);
      return;
    }
    if (isEvent(event, "SMSG_FISH_ESCAPED")) {
      this.tallyActionHint(undefined, "castSpell", "fish_escaped", FISH_ESCAPED_HINT);
      return;
    }
    if (this.pendingCasts.size === 0 || isDecodeError(event.data)) return;
    const own = (caster: string): boolean => this.state.self.guid === undefined || guidKey(caster) === this.state.self.guid;
    const pendingFor = (spellId: number): PendingCast | undefined => {
      const cast = this.pendingCasts.get(spellId);
      if (cast === undefined) return undefined;
      if (Date.now() > cast.expiresAt) {
        this.pendingCasts.delete(spellId);
        return undefined;
      }
      return cast.sinceSeq === undefined || event.seq > cast.sinceSeq ? cast : undefined;
    };
    if (isEvent(event, "SMSG_SPELL_START")) {
      const d = event.data as SpellStartData;
      const cast = own(d.casterGuid) ? pendingFor(d.spellId) : undefined;
      if (cast !== undefined) cast.expiresAt = Date.now() + d.castTimeMs + CAST_VERDICT_MS;
      return;
    }
    if (isEvent(event, "SMSG_SPELL_GO")) {
      const d = event.data as SpellGoData;
      const cast = own(d.casterGuid) ? pendingFor(d.spellId) : undefined;
      if (cast === undefined) return;
      cast.landed = true;
      cast.expiresAt = Date.now() + CAST_LANDED_MS;
      this.noteGoneNode(cast);
      return;
    }
    if (isEvent(event, "SMSG_INVENTORY_CHANGE_FAILURE")) {
      this.lastItemRefusal = { result: (event.data as InventoryChangeFailureData).result, ts: event.ts };
      return;
    }
    let failed: ({ spellId: number; result: number; reason: string | undefined } & Partial<CastFailedData>) | undefined;
    if (isEvent(event, "SMSG_CAST_FAILED")) failed = event.data as CastFailedData;
    else if (isEvent(event, "SMSG_SPELL_FAILURE") && own((event.data as SpellFailureData).casterGuid)) {
      failed = event.data as SpellFailureData;
    }
    if (failed === undefined) return;
    // The item refusal a client shows in place of the cast's: what a craft has
    // no bag room for is refused as an item, in the same tick, before it.
    const item = this.lastItemRefusal;
    const noRoom = failed.reason === "dont_report" && item !== undefined && item.result !== 0 && Math.abs(event.ts - item.ts) <= SAME_TICK_MS;
    if (failed.reason === "dont_report" && !noRoom) return;
    const cast = pendingFor(failed.spellId);
    if (cast === undefined) return;
    // Past its landing only an effect's own failure is this cast's; the end
    // of a channel or a cancel is not.
    if (cast.landed && (event.opcode !== "SMSG_CAST_FAILED" || failed.reason === "interrupted")) return;
    this.pendingCasts.delete(failed.spellId);
    if (noRoom) {
      const words = `the server refused the item it makes: ${inventoryResultText(item.result) ?? `inventory result ${item.result}`}`;
      this.tallyActionHint(cast.origin, "castSpell", "no_room", castFailedHint(this.state, cast, "dont_report", "dont_report", undefined, words));
      return;
    }
    const status = failed.reason ?? `code_${failed.result}`;
    // The cast bar as the failure found it: a refusal leaves a running cast
    // standing, and the interrupt's own SMSG_SPELL_FAILURE, which clears it,
    // follows this SMSG_CAST_FAILED.
    const casting = castInProgress(this.state, event.ts);
    if (status === "not_ready" && casting !== undefined) {
      this.tallyActionHint(cast.origin, "castSpell", status, castFailedHint(this.state, cast, status, status, casting));
      return;
    }
    if (status !== "interrupted") {
      const said =
        status === "not_ready"
          ? notReadyDetail(this.state, cast.spellId, event.ts, this.ownCastAt.get(cast.spellId), this.lastOwnCast)
          : undefined;
      const cls = status === "caster_dead" ? BY_DEATH : undefined;
      this.tallyActionHint(cast.origin, "castSpell", status, castFailedHint(this.state, cast, status, status, undefined, said, failed), undefined, cls);
      return;
    }
    // An interrupt names no cause on the wire: the core answers every
    // cancel `interrupted` (`Spell::cancel`). What this client can tell
    // apart is what it sent itself during the cast (a move, a loot, a
    // cancel), its own death or stun (the core interrupts inside either, so
    // health 0 or the stunned flag lands just after the failure), a target
    // that left view, and a hit that landed in the same instant. Each is
    // said with the meaning of the refusal it amounts to; with none of
    // them, that the server gave no cause. Only the death makes it no fault
    // of the caller's code (operator, 2026-11-18); a hit or a stun while
    // alive is a cast that failed. Until the death window passes, a cause
    // not yet seen may still be the death (`settlesAt`).
    const tally = (cause: string, said?: string, pending?: true): void =>
      this.tallyActionHint(
        cast.origin,
        "castSpell",
        status,
        castFailedHint(this.state, cast, status, cause, undefined, said),
        undefined,
        cause === "caster_dead" ? BY_DEATH : pending ? { settlesAt: Date.now() + CAST_DEATH_WINDOW_MS } : undefined,
      );
    if (this.ownMoveSince(cast.sentAt)) return tally("moving");
    if (this.ownLootAt !== undefined && this.ownLootAt >= cast.sentAt) return tally("interrupted_by_loot");
    if (this.ownCancel !== undefined && this.ownCancel.at >= cast.sentAt && this.ownCancel.spellId === cast.spellId) {
      return tally("interrupted_by_cancel");
    }
    const dead = (): boolean => this.state.self.dead;
    const stunned = (): boolean => this.state.self.stunned?.value === true;
    const later = (): string | undefined => (dead() ? "caster_dead" : stunned() ? "interrupted_stunned" : undefined);
    const now = later();
    if (now !== undefined) return tally(now);
    // Noted now, so a drain in between still carries it, and reworded in
    // place (the count unchanged) if the death or the stun follows.
    const target = cast.targetGuid === undefined ? undefined : guidKey(cast.targetGuid);
    const hit = sameInstantHit(this.state, this.events.recent(INTERRUPT_HIT_LOOKBACK), event);
    if (target !== undefined && target !== this.state.self.guid && !this.state.nearby.has(target)) tally("interrupted_target_gone", undefined, true);
    else if (hit !== undefined) {
      tally(status, `it was interrupted in the same instant ${hit} landed on you; the server names no cause, and a hit or an interrupt effect ends some casts`, true);
    } else tally(status, INTERRUPT_NO_CAUSE, true);
    this.events
      .waitFor(() => later() !== undefined, { timeout: CAST_DEATH_WINDOW_MS, includeBuffered: false, description: "own death or stun after an interrupt" })
      .then(
        () => {
          const cause = later() ?? status;
          if (cause === "caster_dead") this.castDeathAt = Date.now();
          this.rewordActionHint(cast.origin, "castSpell", status, castFailedHint(this.state, cast, status, cause), cause === "caster_dead");
        },
        () => {},
      );
  }

  /**
   * The harness line for being moved: own position jumping more than
   * `OWN_JUMP_YARDS` (or to another map) while no move of this client's is
   * walking — a spirit healer's port, a hearthstone, the release to a
   * graveyard, a flight's landing. The line is noted at once and reworded in
   * place when the `WB_AREA` naming the new place follows, a tick later.
   */
  private watchOwnJump(event: StreamEvent): void {
    const now = this.state.self.position;
    if (now === undefined) return;
    const prev = this.lastOwnPosition;
    if (prev !== undefined && prev.seq === now.seq) return;
    this.lastOwnPosition = { pos: now.value, seq: now.seq, epoch: this.events.epoch };
    if (prev === undefined || prev.epoch !== this.events.epoch) return;
    const walking = this.ownMove !== undefined && (this.ownMove.moveId === undefined || this.ownMove.moveId > this.lastMoveVerdictId);
    if (walking) return;
    const sameMap = prev.pos.map === now.value.map;
    const yards = sameMap ? distance2d(prev.pos, now.value) : undefined;
    if (yards !== undefined && yards <= OWN_JUMP_YARDS) return;
    const line = (): string => ownJumpNote(this.state, now.value, yards);
    this.tallyActionHint(undefined, "position", "moved", line());
    void this.awaitAreaAfter(event.seq, Date.now() + AREA_AFTER_PORT_MS).then(() => this.rewordActionHint(undefined, "position", "moved", line()));
  }

  /**
   * Whether this client moved the character since `at`: a `move_to` sent at
   * or after it, or one sent before that has had no verdict yet (the
   * character was still walking).
   */
  private ownMoveSince(at: number): boolean {
    const m = this.ownMove;
    if (m === undefined) return false;
    return m.sentAt >= at || m.moveId === undefined || m.moveId > this.lastMoveVerdictId;
  }

  /** `CMSG_CANCEL_CAST`. */
  cancelCast(spellId: number): Promise<ActionResponse> {
    this.ownCancel = { at: Date.now(), spellId };
    return this.action({ action: "cancel_cast", spellId });
  }

  /**
   * `CMSG_GAMEOBJ_USE` — doors, buttons, quest objects. Takes the guid string,
   * a unit from `state.units(...)` / `state.closest(...)`, or its name.
   *
   * A door or button whose lock a client honours is refused by the module,
   * nothing sent (`409 locked`, module/PROTOCOL.md): the core opens it to a
   * plain use whatever its lock, so the check is the client's. A client
   * opens one with its key the way it uses any item, `CMSG_USE_ITEM` of the
   * key at it, so with a fitting key carried (bags or keyring) that is what
   * is sent; without one the answer is `locked` with what the lock takes.
   *
   * The server ignores a use from out of its reach without a word, so a use
   * the cached positions put out of it is refused locally as `too_far`,
   * nothing sent (`gameObjectUseOutOfReach`).
   */
  interact(target: GuidOrUnit): Promise<WithResolved<InteractResult>> {
    return this.byName(target, "interact(guid)", (guid) => this.useGameObject(guid, true));
  }

  /**
   * `interact`'s body. `judgeReach` false sends a use the cache puts out of
   * reach anyway: `openMailbox` sends it as a client does, and its own reach
   * is the mail list's, measured by the mailbox's model box.
   */
  private async useGameObject(guid: string, judgeReach: boolean): Promise<InteractResult> {
    if (this.isChest(guid)) {
      const gather = this.gatherSkillOf(guid);
      if (gather !== undefined) {
        return {
          ok: false,
          status: "chest",
          hint:
            `this is gathered with ${gather.name ?? `skill ${gather.skillId}`}, and the server ignores CMSG_GAMEOBJ_USE on it: ` +
            "call lootCorpse(guid) instead, which casts your gathering spell at it, waits for the window and empties it",
        };
      }
      return {
        ok: false,
        status: "chest",
        hint:
          "this is a chest: the server ignores CMSG_GAMEOBJ_USE on chests (a client opens one by casting its " +
          "lock's Opening spell at it) — call lootCorpse(guid) instead, which casts, waits for the window and empties it",
      };
    }
    const far = judgeReach ? gameObjectUseOutOfReach(this.state, guid) : undefined;
    if (far !== undefined) {
      const hint = tooFarHint(far.name ?? "game object", far.distance, far.reach);
      this.noteActionHint("interact", "too_far", hint);
      return { ok: false, status: "too_far", distance: far.distance, hint };
    }
    const doorBefore = this.doorOrButtonState(guid);
    try {
      const ack = await this.action({ action: "interact", guid });
      return doorBefore === undefined ? ack : await this.doorAfterUse(ack, guid, doorBefore);
    } catch (e) {
      if (!(e instanceof WrathRequestError && e.code === "locked")) throw e;
      const lock = this.noteLock(guid, e.body);
      const key = carriedKey(this.state, lock.keys);
      if (key !== undefined) return this.useKeyAt(key, guid, true);
      const hint = lockedHint(this.state, guid, lock);
      this.noteActionHint("interact", "locked", hint);
      return { ok: false, status: "locked", ...lock, hint };
    }
  }

  /**
   * Use a carried key on a locked object, as a client does: `use_item` of
   * the key aimed at it, the key's own Opening spell, which the server checks
   * against the lock's key items (`Spell::CanOpenLock`). The server's refusal
   * of the spell, or of the item, comes back as `useItem`'s does. With
   * `untilEnd` (a door or button, `interact`) the cast is waited out
   * (`openingCastEnd`): its own cast time, during which moving cancels it,
   * and the object's state after it. A chest's caller waits for its loot
   * window instead.
   */
  private async useKeyAt(
    key: BagSlotItem,
    guid: string,
    untilEnd = false,
  ): Promise<(ActionResponse & OpenedFields & { key: number }) | Extract<UseItemResult, { ok: false; status: "cast_failed" | "refused" }>> {
    const sinceSeq = this.events.recent(1)[0]?.seq;
    const sentAt = Date.now();
    const ack = await this.action({ action: "use_item", bag: key.bag, slot: key.slot, targetGuid: guid });
    const spellId = onUseSpellOf(this.state, key);
    if (spellId !== undefined && untilEnd) {
      const end = await this.openingCastEnd(spellId, guid, sinceSeq, key.guid);
      const label = `${JSON.stringify(key.name ?? `item ${key.itemId ?? "?"}`)} (spell ${spellId})`;
      const base: ActionResponse & { key: number } = { ...ack, key: key.itemId ?? 0 };
      return this.openingAnswer("interact", base, end, label, spellId, guid, sentAt);
    }
    if (spellId !== undefined) {
      const refusal = await this.useItemVerdict(key, spellId, sinceSeq, { targetGuid: guid });
      // useItemVerdict answers only these two refusals.
      if (refusal !== undefined) return refusal as Extract<UseItemResult, { ok: false; status: "cast_failed" | "refused" }>;
    }
    return { ...ack, key: key.itemId ?? 0 };
  }

  /** Whether the state cache knows `guid` as a chest-type game object. */
  private isChest(guid: string): boolean {
    return this.state.units({ type: "gameObject" }).some((u) => u.guid === guid && u.goType === "chest");
  }

  /** The gathering skill a node's lock asks (herbalism, mining), or undefined for any other object. */
  private gatherSkillOf(guid: string): RequiredSkill | undefined {
    const key = guidKey(guid);
    const needs = this.state.units({ type: "gameObject" }).find((u) => u.guid === key)?.requiresSkill;
    return needs !== undefined && needs.skillId in GATHER_SPELLS ? needs : undefined;
  }

  /**
   * Gather a node as a client's right-click does: the gathering spell in the
   * book, cast at it, and the loot window its landing opens. A refusal comes
   * back in the words `castSpell`'s hint has for it. `empty` is a cast that
   * landed and opened nothing.
   */
  private async gatherNode(
    guid: string,
    needs: RequiredSkill,
    since: number | undefined,
    timeout: number,
  ): Promise<{ window: StreamEvent } | { empty: true } | { failed: number | undefined; hint: string }> {
    const spellId = GATHER_SPELLS[needs.skillId]!.find((id) => this.state.bookSpell(id) !== undefined);
    if (spellId === undefined) {
      return { failed: undefined, hint: `${this.state.nearby.get(guid)?.name?.value ?? "the node"}: ${gatherNeeds(this.state, needs)}; nothing was sent` };
    }
    await this.dispatchCast(spellId, guid);
    const isWindow = (e: StreamEvent): boolean => isEvent(e, "SMSG_LOOT_RESPONSE") && guidKey((e.data as LootResponseData).guid) === guid;
    const isRefusal = (e: StreamEvent): boolean =>
      isEvent(e, "SMSG_CAST_FAILED") && (e.data as CastFailedData).spellId === spellId;
    const ours = (e: StreamEvent, from: number | undefined): boolean => (from === undefined || e.seq > from) && !isDecodeError(e.data);
    const landed = (e: StreamEvent): boolean =>
      isEvent(e, "SMSG_SPELL_GO") &&
      (e.data as SpellGoData).spellId === spellId &&
      guidKey((e.data as SpellGoData).casterGuid) === this.state.self.guid;
    let verdict = await this.waitEvent((e) => ours(e, since) && (isWindow(e) || isRefusal(e) || landed(e)), {
      timeout,
      ...(since === undefined ? {} : { sinceSeq: since, includeBuffered: true }),
      description: `the loot window or the cast verdict for ${this.state.bookSpell(spellId)?.name ?? "the gathering spell"} (${spellId}) on ${guid}`,
    });
    if (landed(verdict)) {
      const from = verdict.seq;
      try {
        verdict = await this.waitEvent((e) => ours(e, from) && (isWindow(e) || isRefusal(e)), {
          timeout: GATHER_WINDOW_MS,
          sinceSeq: from,
          includeBuffered: true,
        });
      } catch (e) {
        if (!(e instanceof EventTimeoutError)) throw e;
        return { empty: true };
      }
    }
    if (isWindow(verdict)) return { window: verdict };
    const d = verdict.data as CastFailedData;
    const cast: PendingCast = { spellId, targetGuid: guid, sinceSeq: since, sentAt: 0, origin: undefined, expiresAt: 0 };
    const reason = d.reason ?? `code_${d.result}`;
    return { failed: d.result, hint: castFailedHint(this.state, cast, reason, reason, undefined, undefined, d) };
  }

  /**
   * The loot window a spell or a bobber opened on `id`, or is about to. Such a
   * window never answers `CMSG_LOOT`: the server drops it for an object or an
   * item, and on a corpse being skinned it ends the cast. So a cast of ours
   * still running at `id` is waited out, and an object's or an item's window
   * is awaited; that cast's refusal comes back as one. On a unit only skinning
   * counts, either way: a Fireball still in the air as its target died, or a
   * pickpocket's window, has nothing to do with the corpse's loot. Undefined
   * when `id` is a corpse to loot as usual.
   */
  private async openedWindow(id: string, since: number | undefined, timeout: number): Promise<StreamEvent | { failed: number; hint: string } | undefined> {
    const type = this.state.nearby.get(id)?.objectType?.value;
    const thing = type === "gameObject" || type === "item";
    const now = (): StreamEvent | undefined => {
      const open = this.state.lastLoot();
      if (open === undefined || open.guid !== id) return undefined;
      if (!thing && open.lootType !== LOOT_TYPE_SKINNING) return undefined;
      const data = { guid: open.guid, lootType: open.lootType, gold: open.gold, items: open.items };
      return { seq: open.seq, ts: open.ts, opcode: "SMSG_LOOT_RESPONSE", opcodeId: 0x160, data } as unknown as StreamEvent;
    };
    const open = now();
    if (open !== undefined) return open;
    const running = [...this.pendingCasts.values()].find(
      (c) => !c.landed && c.expiresAt > Date.now() && (thing || SKINNING_SPELLS.has(c.spellId)) && ((c.targetGuid !== undefined && guidKey(c.targetGuid) === id) || c.targetItem?.guid === id),
    );
    const usable = thing && !this.isChest(id);
    if (running === undefined && !usable) return undefined;
    const spellId = running?.spellId;
    try {
      const e = await this.waitEvent(
        (e) =>
          (since === undefined || e.seq > since) &&
          !isDecodeError(e.data) &&
          ((isEvent(e, "SMSG_LOOT_RESPONSE") && guidKey((e.data as LootResponseData).guid) === id) ||
            (isEvent(e, "SMSG_CAST_FAILED") && (e.data as CastFailedData).spellId === spellId)),
        { timeout: running === undefined ? Math.min(timeout, OPENED_WINDOW_MS) : timeout },
      );
      if (e.opcode === "SMSG_LOOT_RESPONSE" || running === undefined) return e;
      const d = e.data as CastFailedData;
      const reason = d.reason ?? `code_${d.result}`;
      return { failed: d.result, hint: castFailedHint(this.state, running, reason, reason, undefined, undefined, d) };
    } catch (e) {
      if (!(e instanceof EventTimeoutError)) throw e;
      if (running !== undefined) return undefined;
      throw new EventTimeoutError(e.timeoutMs, `the loot window (SMSG_LOOT_RESPONSE): none opened; ${lootSilenceNote(this.state, id)}`);
    }
  }

  /**
   * Open a chest the way a client does: cast the lock's Opening spell at it
   * (see `CHEST_OPEN_SPELLS`) and wait for the loot window the server sends
   * on the cast landing. Returns the window event, or the refusal that ended
   * the ladder. `since` bounds the events considered.
   */
  private async openChest(
    guid: string,
    since: number | undefined,
    timeout: number,
  ): Promise<{ window: StreamEvent } | { refused: number } | { locked: LockNeeds } | { keyRefused: Extract<UseItemResult, { ok: false }> }> {
    let from = since;
    let lastResult = SPELL_FAILED_BAD_TARGETS;
    for (const spellId of CHEST_OPEN_SPELLS) {
      try {
        await this.dispatchCast(spellId, guid);
      } catch (e) {
        // A chest flagged locked takes no open-hand Opening spell (the
        // module's 409, nothing sent): its key, carried, is used on it the
        // way interact uses a door's, and the window it opens is awaited.
        if (!(e instanceof WrathRequestError && e.code === "locked")) throw e;
        const lock = this.noteLock(guid, e.body);
        const key = carriedKey(this.state, lock.keys);
        if (key === undefined) return { locked: lock };
        const used = await this.useKeyAt(key, guid);
        if (used.ok === false) return { keyRefused: used };
        const window = await this.waitEvent(
          (ev) => (from === undefined || ev.seq > from) && !isDecodeError(ev.data) && isEvent(ev, "SMSG_LOOT_RESPONSE") && guidKey((ev.data as LootResponseData).guid) === guid,
          { timeout, description: `the loot window after using ${key.name ?? `item ${key.itemId}`} on ${guid}` },
        );
        return { window };
      }
      const verdict = await this.waitEvent(
        (e) =>
          (from === undefined || e.seq > from) &&
          !isDecodeError(e.data) &&
          ((isEvent(e, "SMSG_LOOT_RESPONSE") && guidKey((e.data as LootResponseData).guid) === guid) ||
            (isEvent(e, "SMSG_CAST_FAILED") && (e.data as CastFailedData).spellId === spellId) ||
            (isEvent(e, "SMSG_SPELL_FAILURE") && (e.data as SpellFailureData).spellId === spellId)),
        { timeout, description: `the loot window or the cast verdict for Opening (${spellId}) on ${guid}` },
      );
      if (verdict.opcode === "SMSG_LOOT_RESPONSE") return { window: verdict };
      lastResult = (verdict.data as CastFailedData | SpellFailureData).result;
      from = verdict.seq;
      // Only "wrong lock type" moves the ladder on; anything else (moving,
      // interrupted, too far) would fail the next spell the same way.
      if (verdict.opcode !== "SMSG_CAST_FAILED" || lastResult !== SPELL_FAILED_BAD_TARGETS) break;
    }
    return { refused: lastResult };
  }

  /** `CMSG_GOSSIP_HELLO` — opens the NPC menu (`SMSG_GOSSIP_MESSAGE`). */
  gossipHello(target: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "gossipHello(guid)", (guid) => this.action({ action: "gossip_hello", guid }));
  }

  /**
   * `CMSG_GOSSIP_SELECT_OPTION`; ids come from `SMSG_GOSSIP_MESSAGE`.
   *
   * Two forms. The raw form takes the numeric `menuId` and `optionId` straight
   * off the packet. The convenience form takes just an `option` — an option's
   * visible `text` (case-insensitive exact, or a unique substring) or its
   * `optionId` — and resolves it against the menu last observed open for this
   * NPC (`state.lastGossip(guid)`), filling in the `menuId` from there. The
   * guid itself takes the same three forms every other referent does — a guid,
   * a unit, or a name in view.
   *
   * The convenience form throws (nothing is dispatched) when no menu is open
   * for the guid, when the text matches no option or more than one, or when a
   * numeric option is not on the menu — every rejection lists the options so
   * the next call is obvious. A menu is only ever read from the
   * `SMSG_GOSSIP_MESSAGE`/`SMSG_GOSSIP_COMPLETE` fold; the server is not
   * queried.
   *
   * An option the menu marks `coded` (`state.lastGossip(guid).options[].coded`)
   * takes the text a client's box would send as the trailing `code`. The
   * convenience form refuses a coded option with no code, and a code on an
   * option that is not coded; the raw form sends what it is given.
   */
  gossipSelect(guid: GuidOrUnit, option: string | number, code?: string): Promise<WithResolved<ActionResponse>>;
  gossipSelect(guid: GuidOrUnit, menuId: number, optionId: number, code?: string): Promise<WithResolved<ActionResponse>>;
  async gossipSelect(
    guid: GuidOrUnit,
    a: string | number,
    b?: number | string,
    c?: string,
  ): Promise<WithResolved<ActionResponse>> {
    return this.byName(guid, "gossipSelect(guid, ...)", (id) => {
      if (typeof b === "number") {
        // Raw form: caller supplied both menuId and optionId.
        return this.action({
          action: "gossip_select",
          guid: id,
          menuId: a as number,
          optionId: b,
          ...(c !== undefined ? { code: c } : {}),
        });
      }
      // Convenience form: resolve against the last observed menu. `async`, so a
      // bad option is a rejected promise like every other helper, not a
      // synchronous throw.
      const { menuId, optionId, coded } = this.resolveGossipOption(id, a);
      if (coded && b === undefined) {
        throw new TypeError(
          `gossipSelect(guid, ${JSON.stringify(a)}): option ${optionId} takes a code and none was given — ` +
            `pass it as the last argument, gossipSelect(guid, option, code).`,
        );
      }
      if (!coded && b !== undefined) {
        throw new TypeError(
          `gossipSelect(guid, ${JSON.stringify(a)}, code): option ${optionId} does not take a code; ` +
            `the server would ignore it. Select it without one.`,
        );
      }
      return this.action({
        action: "gossip_select",
        guid: id,
        menuId,
        optionId,
        ...(b !== undefined ? { code: b } : {}),
      });
    });
  }

  /**
   * `CMSG_QUESTGIVER_HELLO`. The answer is `SMSG_QUESTGIVER_QUEST_LIST` — or,
   * on a gossip-flagged NPC, an `SMSG_GOSSIP_MESSAGE` with the quests embedded.
   * `acceptQuestFrom` handles both shapes.
   */
  questList(target: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "questList(guid)", (guid) => this.action({ action: "quest_list", guid }));
  }

  /** `CMSG_QUESTGIVER_QUERY_QUEST` — quest text via `..._QUEST_DETAILS`. */
  questDetails(target: GuidOrUnit, questId: number): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "questDetails(guid, questId)", (guid) =>
      this.action({ action: "quest_details", guid, questId }),
    );
  }

  /** `CMSG_QUESTGIVER_ACCEPT_QUEST`. */
  questAccept(target: GuidOrUnit, questId: number): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "questAccept(guid, questId)", (guid) =>
      this.action({ action: "quest_accept", guid, questId }),
    );
  }

  /** `CMSG_QUESTGIVER_COMPLETE_QUEST` — answered by REQUEST_ITEMS or OFFER_REWARD. */
  questComplete(target: GuidOrUnit, questId: number): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "questComplete(guid, questId)", (guid) =>
      this.action({ action: "quest_complete", guid, questId }),
    );
  }

  /** `CMSG_QUESTGIVER_CHOOSE_REWARD`; index into `choiceRewards`, 0 when none. */
  /**
   * `CMSG_QUESTGIVER_REQUEST_REWARD` — the client's "Continue" on a completable
   * `SMSG_QUESTGIVER_REQUEST_ITEMS` window; answered by OFFER_REWARD.
   */
  questRequestReward(target: GuidOrUnit, questId: number): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "questRequestReward(guid, questId)", (guid) =>
      this.action({ action: "quest_request_reward", guid, questId }),
    );
  }

  questChooseReward(target: GuidOrUnit, questId: number, rewardIndex = 0): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "questChooseReward(guid, ...)", (guid) =>
      this.action({ action: "quest_choose_reward", guid, questId, rewardIndex }),
    );
  }

  /**
   * `CMSG_QUEST_QUERY` — the quest template (title, objective text, required
   * entries and counts) via `SMSG_QUEST_QUERY_RESPONSE`, folded into
   * `state.quests` and onto `state.quest(id).objectives`. The SDK already
   * sends this for every quest that enters the log; call it only for a quest
   * you do not hold.
   */
  questQuery(questId: number): Promise<ActionResponse> {
    return this.action({ action: "quest_query", questId });
  }

  /**
   * `CMSG_QUESTGIVER_STATUS_QUERY` — the !/? marker for one questgiver, via
   * `SMSG_QUESTGIVER_STATUS`, folded onto `state.units()` as `questGiver`.
   * The SDK already sends this for every questgiver that comes into view and
   * refreshes all of them when the quest log changes; pass no guid to refresh
   * everything in view now (`CMSG_QUESTGIVER_STATUS_MULTIPLE_QUERY`).
   */
  questGiverStatusQuery(target?: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    if (target === undefined) return this.action({ action: "questgiver_status_multiple_query" });
    return this.byName(target, "questGiverStatusQuery(guid?)", (guid) =>
      this.action({ action: "questgiver_status_query", guid }),
    );
  }

  /** `CMSG_QUESTLOG_REMOVE_QUEST`; the module maps quest id to log slot. */
  questAbandon(questId: number): Promise<ActionResponse> {
    return this.action({ action: "quest_abandon", questId });
  }

  /** `CMSG_LOOT` — opens the loot window (`SMSG_LOOT_RESPONSE`). */
  loot(target: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "loot(guid)", (guid) => this.action({ action: "loot", guid }));
  }

  /**
   * `CMSG_LOOT` plus the auto-loot follow-ups the client sends once the window
   * arrives. Fire-and-forget: prefer `lootCorpse`, which waits.
   */
  lootAll(target: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "lootAll(guid)", (guid) => this.action({ action: "loot_all", guid }));
  }

  /** `CMSG_AUTOSTORE_LOOT_ITEM`; `slot` from `SMSG_LOOT_RESPONSE.items[]`. */
  lootItem(slot: number): Promise<ActionResponse> {
    return this.action({ action: "loot_item", slot });
  }

  /** `CMSG_LOOT_MONEY`. */
  lootMoney(): Promise<ActionResponse> {
    return this.action({ action: "loot_money" });
  }

  /** `CMSG_LOOT_RELEASE` — closes the loot window. */
  lootRelease(target: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "lootRelease(guid)", (guid) => this.action({ action: "loot_release", guid }));
  }

  /** `CMSG_LIST_INVENTORY` — `SMSG_LIST_INVENTORY` follows. */
  vendorList(target: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "vendorList(guid)", (guid) => this.action({ action: "vendor_list", guid }));
  }

  /** `CMSG_BUY_ITEM`; `slot` is the 1-based vendor slot. */
  buyItem(target: GuidOrUnit, itemId: number, slot: number, count?: number): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "buyItem(guid, ...)", (guid) =>
      this.action({ action: "buy_item", guid, itemId, slot, count }),
    );
  }

  /**
   * `CMSG_SELL_ITEM` — sell a carried item to a vendor and wait for the
   * server's verdict; omit `count` to sell the whole stack.
   *
   * Races the item leaving the bags (part of a stack: its count dropping),
   * with the money for it, against `SMSG_SELL_ITEM`, which the core sends only
   * to refuse. A refusal is `status: "refused"` with the `SellResult` code, its
   * name and a hint (`SELL_REFUSAL_HINTS`); neither within `timeout` is
   * `status: "timeout"`. Each is a value, not a throw: it is the game
   * answering, and a loop over a bagful reads every sale's own answer.
   */
  sellItem(target: GuidOrUnit, itemGuid: GuidArg, count?: number, options: SellOptions = {}): Promise<WithResolved<SellItemResult>> {
    // The vendor is a unit in view and takes a name; `itemGuid` is an item's
    // own guid, which is not in that namespace — there is no name-to-item-guid
    // resolver, so it stays the strict guid string.
    // A name here used to reach the wire and come back as the module's
    // `invalid_guid`, worded for a unit; it is answered here, with the guid
    // the bags hold that name under.
    if (typeof itemGuid === "string" && !GUID_TEXT.test(itemGuid.trim())) throw new TypeError(sellItemNameHint(this.state, itemGuid));
    const item = guidArg(itemGuid, "sellItem(..., itemGuid)");
    return this.byName(target, "sellItem(guid, ...)", (guid) => this.sellAndConfirm(guid, item, count, options.timeout ?? 3000));
  }

  private async sellAndConfirm(vendor: string, itemGuid: string, count: number | undefined, timeout: number): Promise<SellItemResult> {
    // Where the item is held now, as the cache sees it: the bags (backpack and
    // worn bags), which is all a client sells from. Deliberately not
    // `state.inventory`: the core moves a sold item into a buyback slot
    // (PLAYER_FIELD_VENDORBUYBACK_SLOT_1, invSlot74 on), and a view that ever
    // served those would make every sale look unsold.
    const held = (): { itemId: number | undefined; name: string | undefined; count: number | undefined } | undefined => {
      const row = this.state.bag().items.find((i) => i.guid === itemGuid);
      return row === undefined ? undefined : { itemId: row.itemId, name: row.name, count: row.count };
    };
    const before = held();
    const facts: SellItemFacts = { itemGuid, itemId: before?.itemId, name: before?.name };
    // Money is a self-only field, absent until an update carried it: an
    // unobserved balance is never guessed at, so it neither gates the wait
    // nor yields an `earned`.
    const moneyBefore = this.state.money?.value;
    const earned = (): number | undefined => {
      const now = this.state.money?.value;
      return moneyBefore !== undefined && now !== undefined && now > moneyBefore ? now - moneyBefore : undefined;
    };
    // Only an item seen held before the sell can be seen to go: a guid the
    // cache never held is answered by the server's refusal or by the timeout.
    const sold = (): boolean => {
      if (before === undefined) return false;
      const now = held();
      if (now === undefined) return true;
      return before.count !== undefined && now.count !== undefined && now.count < before.count;
    };
    // The money for a whole stack rides in the same update as the item
    // leaving; for part of a stack the count drops first and the money follows
    // a tick later. Settling on both makes `earned` the sale's, not a guess.
    const settled = (): boolean => sold() && (moneyBefore === undefined || earned() !== undefined);
    const sinceSeq = this.events.recent(1)[0]?.seq;

    await this.action({ action: "sell_item", guid: vendor, itemGuid, count });

    let refusal: SellItemData | undefined;
    if (!settled()) {
      try {
        await this.waitEvent(
          (e) => {
            if (isEvent(e, "SMSG_SELL_ITEM") && !isDecodeError(e.data) && (sinceSeq === undefined || e.seq > sinceSeq)) {
              const d = e.data as SellItemData;
              // Matched by item, never by vendor: the core sends the vendor
              // guid as 0 when it could not find the vendor, the very case
              // this exists for.
              if (d.result !== 0 && d.itemGuid === itemGuid) {
                refusal = d;
                return true;
              }
            }
            return settled();
          },
          {
            timeout,
            // Buffered events stay in scope on purpose: the refusal can land on
            // the stream while the POST is still in flight, which is what
            // `sinceSeq` fences (the same pattern as equipItem).
            description: `the verdict on selling ${itemGuid} (the item leaving the bags, or SMSG_SELL_ITEM)`,
          },
        );
      } catch (e) {
        // A timeout is the `timeout` answer below; anything else (abort,
        // transport loss) is not this call's to swallow.
        if (!(e instanceof EventTimeoutError)) throw e;
      }
    }

    if (refusal !== undefined) {
      const result = refusal.result;
      const hint = sellRefusalHint(result);
      // Recorded for the harness too, so a snippet that ignores the return
      // value still hears it — and a loop of refusals arrives as one hint
      // with its count.
      this.noteActionHint("sellItem", "refused", hint);
      return { ok: false, status: "refused", ...facts, result, reason: SELL_RESULT_NAMES[result], hint };
    }
    // The item going is the sale; a money update still in flight at the
    // deadline only leaves `earned` unknown.
    // `count` 0 is the wire's "whole stack", the same as leaving it out.
    if (sold()) return { ok: true, status: "sold", ...facts, count: count ? count : before?.count, earned: earned() };
    this.noteActionHint("sellItem", "timeout", SELL_TIMEOUT_HINT);
    return { ok: false, status: "timeout", ...facts, hint: SELL_TIMEOUT_HINT };
  }

  /**
   * `CMSG_REPAIR_ITEM` with item guid 0 — repair everything; with `item`, the
   * one item (its name, guid or `{ bag, slot }`, worn or carried, as
   * `castSpell`'s `targetItem` takes it) — and nothing else.
   *
   * The core drops the packet without a word when the NPC has no repair
   * flag (`GetNPCIfCanInteractWith(guid, UNIT_NPC_FLAG_REPAIR)`), so the ack
   * read as a repair that never happened (tank and healer, 2026-10-20: money
   * unchanged at a vendor with no repair role). When the NPC's flags are
   * observed and lack the bit, the call is refused as `no_repair` and nothing
   * is sent; unobserved flags are sent as before, since only the server knows.
   * An item the character does not hold throws before anything is sent; one it
   * holds that needs no repair is a repair of nothing, as at a client.
   *
   * The answer is what a client sees change (`RepairDone`): the money it cost
   * and which items came back to full durability. The server repairs item by
   * item and skips, without a word, each one the money no longer covers, so a
   * repair short of money leaves items in `stillDamaged`. Options go last,
   * `repairAll(vendor, { timeout })` included.
   */
  repairAll(target: GuidOrUnit, item?: ItemTargetRef | RepairOptions, options: RepairOptions = {}): Promise<WithResolved<RepairAllResult>> {
    // An options object in the item's place (`{ timeout }`, as other helpers take it) is the options.
    if (isRepairOptions(item)) {
      options = item;
      item = undefined;
    }
    // Resolved where the caller stands, so a bad item throws before the vendor
    // lookup and nothing is sent.
    const aim = item === undefined ? undefined : resolveItemTarget(this.state, item as ItemTargetRef, "repairAll(vendor, item)");
    const timeout = options.timeout ?? 2000;
    return this.byName(target, "repairAll(guid)", async (guid): Promise<WithResolved<RepairAllResult>> => {
      const npc = this.state.nearby.get(guidKey(guid));
      const flags = npc?.fields.get("npcFlags")?.value;
      if (typeof flags === "number" && (flags & NPC_FLAG_REPAIR) === 0) {
        const roles = npcRolesOf(flags);
        const hint =
          `${npc?.name?.value ?? "that NPC"} does not repair (its roles: ${roles.length > 0 ? roles.join(", ") : "none"}), ` +
          `so nothing was sent; state.units({ role: "repair" }) lists the repairers in view`;
        this.noteActionHint("repairAll", "no_repair", hint);
        return { ok: false, status: "no_repair", hint };
      }
      // What a repair can change, as the cache reads it: the damaged items (the one asked for, with an item) and the money.
      // Worn and carried only: the server repairs nothing in the bank (`Player::DurabilityRepairAll`, slots below 39).
      const damaged = (): DamagedItem[] =>
        this.state.inventory.flatMap((i) =>
          i.slot < REPAIRED_SLOTS_END && i.durability !== undefined && i.durability.current < i.durability.max && (aim === undefined || i.guid === aim.guid)
            ? [{ guid: i.guid, name: i.name, durability: { current: i.durability.current, max: i.durability.max } }]
            : [],
        );
      const before = damaged();
      const moneyBefore = this.state.money?.value;
      const ack = await this.action({ action: "repair_all", guid, ...(aim === undefined ? {} : { itemGuid: aim.guid }) });
      if (before.length > 0) {
        // The durability and the coinage arrive as update fields; an item still damaged at the deadline is the answer, not an error.
        const settled = (): boolean => damaged().length === 0 && (moneyBefore === undefined || this.state.money?.value !== moneyBefore);
        if (!settled()) {
          try {
            await this.waitEvent(() => settled(), { timeout, description: "the repaired items' durability and the money to update" });
          } catch (e) {
            if (!(e instanceof EventTimeoutError)) throw e;
          }
        }
      }
      const still = damaged();
      const moneyAfter = this.state.money?.value;
      const cost = moneyBefore !== undefined && moneyAfter !== undefined ? Math.max(0, moneyBefore - moneyAfter) : undefined;
      const repaired = before.filter((b) => !still.some((s) => s.guid === b.guid)).map((b) => b.name ?? `item ${b.guid}`);
      const done: RepairDone = {
        ok: true,
        action: ack.action,
        ...(cost !== undefined ? { cost } : {}),
        repaired,
        stillDamaged: still,
        ...(still.length > 0
          ? {
              hint:
                `${still.length === 1 ? "1 item is" : `${still.length} items are`} still damaged: the server repairs an item only while your money covers its cost, ` +
                `and skips the rest without a message${moneyAfter !== undefined ? `; you have ${moneyAfter} copper` : ""}`,
            }
          : {}),
      };
      return aim === undefined ? done : withResolved(aim, done);
    });
  }

  /**
   * `CMSG_AUTOEQUIP_ITEM` — equip what is at `bag`/`slot` (as `state.bag()`
   * lists it: bag 255 / slots 23-38 for the backpack, a worn bag's equip slot
   * 19-22 / slots 0..numSlots-1) and wait for the server's verdict.
   *
   * Races the item arriving in an equipment slot (the character's own
   * `invSlot0..22` update fields) against `SMSG_INVENTORY_CHANGE_FAILURE`, so
   * a refusal is returned as `status: "not_equipped"` with the server's
   * `InventoryResult` code and a hint, not as success. The refusal is a value,
   * not a throw: it is the game answering.
   */
  async equipItem(bagOrName: number | string, slot?: number | EquipOptions, options: EquipOptions = {}): Promise<WithResolved<EquipItemResult>> {
    // A name in place of the bag leaves the second argument free, so
    // `equipItem("Bronze Axe", { timeout })` has exactly one reading: shift it.
    if (slot !== null && typeof slot === "object") {
      options = slot;
      slot = undefined;
    }
    const where = resolveItemSlot(this.state.bag().items, bagOrName, slot, "equipItem(bagOrName, slot?)", "state.bag()", "first");
    if ("refusal" in where) {
      this.noteActionHint("equipItem", "no_item", where.refusal);
      return { ok: false, status: "no_item", hint: where.refusal };
    }
    const { bag, slot: at } = where;
    slot = at;
    const before = this.state.bag().items.find((i) => i.bag === bag && i.slot === slot);
    const guid = before?.guid;
    // Every answer this call can give spreads `item`, so a name that only
    // matched by substring or by a typo says so in all of them.
    const item = { bag, slot, itemId: before?.itemId, name: before?.name, ...(where.resolved === undefined ? {} : { resolved: where.resolved }) };
    const sinceSeq = this.events.recent(1)[0]?.seq;
    // What is worn now, so an equip says what it displaced (tank, 14:00:41:
    // Recruit's gear replaced better pieces and the result named only the slot).
    const wornBefore = this.state.inventory.filter((i) => i.slot < BACKPACK_FIRST_SLOT && i.guid !== guid);

    // Where the cache says our item is now: an equipment slot means the server
    // moved it. Without a guid (the slot was never observed) neither this nor
    // `leftSource` can speak, and the answer is `unconfirmed`.
    const equippedSlot = (): number | undefined => {
      if (guid === undefined) return undefined;
      const at = this.state.inventory.find((i) => i.guid === guid);
      return at !== undefined && at.slot < BACKPACK_FIRST_SLOT ? at.slot : undefined;
    };
    // Weaker but still the server's word: the item is no longer anywhere in
    // the carried inventory (backpack or worn bags). Only read when no
    // equipment slot claimed it, so a bag-to-bag shuffle cannot be mistaken
    // for an equip.
    const leftBackpack = (): boolean =>
      guid !== undefined && !this.state.bag().items.some((i) => i.guid === guid);

    await this.action({ action: "equip_item", bag, slot });

    let failure: InventoryChangeFailureData | undefined;
    const settled = (): boolean => equippedSlot() !== undefined || leftBackpack();
    if (!settled()) {
      try {
        await this.waitEvent(
          (e) => {
            if (
              isEvent(e, "SMSG_INVENTORY_CHANGE_FAILURE") &&
              !isDecodeError(e.data) &&
              (sinceSeq === undefined || e.seq > sinceSeq)
            ) {
              const d = e.data as InventoryChangeFailureData;
              if (isOwnInventoryFailure(d, guid)) {
                failure = d;
                return true;
              }
            }
            return settled();
          },
          {
            timeout: options.timeout ?? 3000,
            // Buffered events stay in scope on purpose: the verdict can land on
            // the stream while the POST is still in flight, which is what
            // `sinceSeq` fences (the same pattern as buySpell).
            description:
              `the verdict for equipping bag ${bag} slot ${slot} ` +
              `(the item in an equipment slot, or SMSG_INVENTORY_CHANGE_FAILURE)`,
          },
        );
      } catch (e) {
        // A timeout is the `unconfirmed` answer below; anything else (abort,
        // transport loss) is not this call's to swallow.
        if (!(e instanceof EventTimeoutError)) throw e;
      }
    }

    const landed = equippedSlot();
    if (landed !== undefined) {
      const prior = wornBefore.find((i) => i.slot === landed);
      const replaced = prior === undefined ? undefined : { itemId: prior.itemId, name: prior.name };
      return { ok: true, status: "equipped", ...item, equippedSlot: landed, replaced };
    }
    if (failure !== undefined) {
      const named = inventoryResultText(failure.result);
      const level = failure.requiredLevel;
      const hint =
        `the server refused to equip ${item.name ?? `item ${item.itemId ?? "?"}`} ` +
        `(InventoryResult ${failure.result}${named ? `: ${named}` : ""}` +
        `${level === undefined ? "" : `, needs level ${level}`}) — the item is still at bag ${bag} slot ${slot}`;
      // The hint rides inside the result, and a snippet that ignores the return
      // value sees nothing — so it is recorded for the harness too, exactly as
      // moveTo and activateTaxi record theirs.
      this.noteActionHint("equipItem", "not_equipped", hint);
      return {
        ok: false,
        status: "not_equipped",
        ...item,
        reason: failure.result,
        requiredLevel: level,
        hint,
      };
    }
    if (leftBackpack()) return { ok: true, status: "equipped", ...item, equippedSlot: undefined, replaced: undefined };
    const unconfirmed =
      guid === undefined
        ? `nothing was observed at bag ${bag} slot ${slot} before the equip, so neither outcome could be ` +
          `confirmed — re-read state.bag() and check whether the item moved`
        : `no equipment-slot update and no refusal arrived for bag ${bag} slot ${slot} — re-read ` +
          `state.bag() to see whether the item moved before trying again`;
    this.noteActionHint("equipItem", "unconfirmed", unconfirmed);
    return { ok: false, status: "unconfirmed", ...item, hint: unconfirmed };
  }

  /**
   * `CMSG_USE_ITEM`; the module fills the item guid and its on-use spell.
   * The item is the `bag`/`slot` pair `state.bag()` lists, or its name in
   * place of `bag` (the shared `resolveName`) — a name that names nothing
   * carried, or two different items, throws with what is carried; several
   * stacks of one item use the first in `state.bag()` order.
   *
   * A quest-start item with no on-use spell (a found letter, the Tome of
   * Divinity) is not a spell cast: the module right-clicks it the way a
   * client does (`CMSG_QUESTGIVER_QUERY_QUEST` with the item's own guid as the
   * questgiver) and the server offers the quest with
   * `SMSG_QUESTGIVER_QUEST_DETAILS`. When the item's tooltip says it starts a
   * quest, this waits for that offer and reports it as `questOffer`; taking
   * it is `acceptQuestFrom(questOffer.itemGuid, questOffer.questId)` — the
   * item guid stands where an NPC guid would (2026-08-30, the Tome of
   * Divinity defect).
   *
   * An item that opens for loot (a clam, a satchel, a lockbox) is opened the
   * way a client's right-click does it, `CMSG_OPEN_ITEM`, and its window is
   * emptied as `lootCorpse` empties a corpse's: the answer is `looted`,
   * `none_stored` or `empty` with what reached the bag, or `refused` with the
   * `InventoryResult` (a locked lockbox).
   *
   * `options.targetItem` and `options.targetPoint` aim the item's spell at
   * another item or a point on the ground (`CastTargetOptions`).
   * A `targetPoint` that names no point (no z, a unit out of view) is
   * `{ ok: false, status: "unknown_target", hint }`, with nothing sent.
   */
  async useItem(bagOrName: number | string, slot?: number | GuidOrUnit, targetGuid?: GuidOrUnit, options: UseItemOptions = {}): Promise<WithResolved<UseItemResult>> {
    // `useItem("Healing Potion", guid)`: with a name, the second argument
    // cannot be a slot, so the guid it holds is the target.
    if (typeof bagOrName === "string" && slot !== undefined) {
      targetGuid = slot as GuidOrUnit;
      slot = undefined;
    }
    const glyphSlot = options.glyphSlot;
    if (glyphSlot !== undefined && !(Number.isInteger(glyphSlot) && glyphSlot >= 0 && glyphSlot < GLYPH_SLOTS)) {
      throw new TypeError(`useItem(..., { glyphSlot }): glyphSlot is a glyph slot 0-${GLYPH_SLOTS - 1} (got ${JSON.stringify(glyphSlot)})`);
    }
    // The keyring is carried too: a key is used by its name as any item is.
    const carried = (): BagSlotItem[] => {
      const b = this.state.bag();
      return [...b.items, ...b.keyring];
    };
    const found = resolveItemSlot(carried(), bagOrName, slot as number | undefined, "useItem(bagOrName, slot?)", "state.bag()", "first");
    if ("refusal" in found) throw new TypeError(found.refusal);
    const aim = this.castAim(options, "useItem");
    if ("refusal" in aim) return aim.refusal;
    // The used item's own fuzzy match is the one reported; a target item's
    // only when the used item matched exactly.
    const where = found.resolved === undefined && aim.resolved !== undefined ? { ...found, resolved: aim.resolved } : found;
    const { bag } = where;
    slot = where.slot;
    const item = carried().find((i) => i.bag === bag && i.slot === slot);
    const startQuest = questStartedBy(this.state, item);
    const spellId = onUseSpellOf(this.state, item);
    // The module accepts an item with neither an on-use spell nor a quest to
    // start only when it opens for loot, so an ack for one whose tooltip (its
    // spell list included) is cached is an open, and the window it brings is
    // emptied like a corpse's.
    const opens = item !== undefined && spellId === undefined && startQuest === undefined && item.itemId !== undefined &&
      this.state.items.get(item.itemId)?.value?.spells !== undefined;
    const sinceSeq = this.events.recent(1)[0]?.seq;
    const sentAt = Date.now();
    const targetKey = targetGuid === undefined ? undefined : this.targetGuid(targetGuid, "useItem(..., targetGuid)");
    // Collected from before the dispatch, as lootCorpse does, so no push slips
    // in ahead of the listener.
    const stored: StoredLootItem[] = [];
    const offPush = opens
      ? this.events.on("SMSG_ITEM_PUSH_RESULT", (e: StreamEvent) => {
          if (isDecodeError(e.data) || (sinceSeq !== undefined && e.seq <= sinceSeq)) return;
          const d = e.data as ItemPushResultData;
          if (d.looted) stored.push({ itemId: d.itemId, count: d.count });
        })
      : undefined;
    try {
      let ack: ActionResponse;
      try {
        ack = await this.action({
          action: "use_item",
          bag,
          slot,
          targetGuid: targetKey,
          ...(glyphSlot === undefined ? {} : { glyphSlot }),
          ...aimFields(aim),
        });
      } catch (err) {
        // A bare item_not_usable cannot be told apart from "the slot shifted
        // under me" (roster-sonnet-20260822); say what the local cache thinks is
        // at that address so the model does not have to guess.
        if (err instanceof WrathRequestError && err.code === "item_not_usable") {
          const label = item === undefined ? "" : `${item.name ?? `item ${item.itemId ?? "?"}`}${item.count !== undefined ? ` x${item.count}` : ""}`;
          err.message += item === undefined
            ? ` — local state sees nothing at bag ${bag} slot ${slot}; slots shift after looting/selling, re-read state.bag()`
            : startQuest !== undefined
              ? ` — local state sees ${label} at bag ${bag} slot ${slot}, and its tooltip says it starts quest ${startQuest}: this module build predates quest-start items and must be rebuilt; until then the quest cannot be started from the item`
              : ` — local state sees ${label} at bag ${bag} slot ${slot}: that item has no on-use spell and no quest to start (per its tooltip, state.items), and does not open for loot`;
        }
        throw err;
      }
      // A key's (or any item's) cast at a door or button is waited out as
      // interact waits a carried key's: the door's state after it, or the
      // interrupt or refusal that ended it.
      if (spellId !== undefined && item !== undefined && targetKey !== undefined && this.isDoorOrButton(targetKey)) {
        const end = await this.openingCastEnd(spellId, targetKey, sinceSeq, item.guid);
        const label = `${JSON.stringify(item.name ?? `item ${item.itemId ?? "?"}`)} (spell ${spellId})`;
        return withResolved(where, this.openingAnswer("useItem", ack, end, label, spellId, targetKey, sentAt));
      }
      if (spellId !== undefined && item !== undefined) {
        const refusal = await this.useItemVerdict(item, spellId, sinceSeq, { targetGuid, ...aim });
        if (refusal !== undefined) return withResolved(where, refusal);
      }
      if (opens) return withResolved(where, await this.openedItemLoot(item, sinceSeq, stored, options.timeout ?? 10_000));
      if (startQuest === undefined || item === undefined) return withResolved(where, ack);
      const offer = await this.waitEvent((e) => questOfferOrRefusal(e, startQuest, sinceSeq), {
        timeout: options.timeout ?? 10_000,
        description:
          `the quest offer (SMSG_QUESTGIVER_QUEST_DETAILS for quest ${startQuest}, or SMSG_QUESTGIVER_QUEST_INVALID) ` +
          `from ${item.name ?? `item ${item.itemId}`}; check state.quest(id)`,
      });
      if (isEvent(offer, "SMSG_QUESTGIVER_QUEST_INVALID")) {
        const reason = (offer.data as QuestGiverQuestInvalidData).reason;
        const hint = questInvalidHint(startQuest, reason);
        this.noteActionHint("useItem", "quest_refused", hint);
        return withResolved(where, { ok: false, status: "quest_refused", questId: startQuest, reason, hint });
      }
      const data = offer.data as QuestGiverQuestDetailsData;
      return withResolved(where, { ...ack, questOffer: { questId: data.questId, title: data.title, itemGuid: item.guid } });
    } finally {
      offPush?.();
    }
  }

  /**
   * The loot of an item `useItem` opened (`CMSG_OPEN_ITEM`): its window
   * (`SMSG_LOOT_RESPONSE` under the item's own guid) emptied the client's way,
   * as a chest's is, and the bag pushes counted. A window that closes at once
   * is `empty`; a refusal is `SMSG_INVENTORY_CHANGE_FAILURE` and comes back as
   * `refused`. Silence throws `EventTimeoutError`.
   */
  private async openedItemLoot(
    item: BagSlotItem,
    sinceSeq: number | undefined,
    stored: StoredLootItem[],
    timeout: number,
  ): Promise<UseItemResult> {
    const ours = (guid: string) => guidKey(guid) === item.guid;
    // A locked item is refused naming it; a dead opener is refused naming no
    // item (HandleOpenItemOpcode sends EQUIP_ERR_YOU_ARE_DEAD with none, which
    // the tap serves as guid "0"), so that counts as this open's answer too.
    const refusal = (d: InventoryChangeFailureData) =>
      isOwnInventoryFailure(d, item.guid) || (d.result !== 0 && d.itemGuid !== undefined && guidKey(d.itemGuid) === "0");
    const first = await this.waitEvent(
      (e) =>
        (sinceSeq === undefined || e.seq > sinceSeq) &&
        !isDecodeError(e.data) &&
        ((isEvent(e, "SMSG_LOOT_RESPONSE") && !isLootError(e.data as LootResponseData) && ours((e.data as LootWindowData).guid)) ||
          (isEvent(e, "SMSG_LOOT_RELEASE_RESPONSE") && ours((e.data as { guid: string }).guid)) ||
          (isEvent(e, "SMSG_INVENTORY_CHANGE_FAILURE") && refusal(e.data as InventoryChangeFailureData))),
      {
        timeout,
        description:
          `the loot window of ${item.name ?? `item ${item.itemId}`} (SMSG_LOOT_RESPONSE, SMSG_LOOT_RELEASE_RESPONSE ` +
          `or SMSG_INVENTORY_CHANGE_FAILURE)`,
      },
    );
    if (isEvent(first, "SMSG_INVENTORY_CHANGE_FAILURE")) {
      const code = (first.data as InventoryChangeFailureData).result;
      const hint = `${JSON.stringify(item.name ?? `item ${item.itemId ?? "?"}`)} was not opened: ${inventoryResultText(code) ?? `inventory error ${code}`}`;
      this.noteActionHint("useItem", "refused", hint);
      return { ok: false, status: "refused", result: code, hint };
    }
    if (isEvent(first, "SMSG_LOOT_RELEASE_RESPONSE")) return { ok: false, status: "empty", gold: 0, items: [] };
    // What the server refuses to store from here on, for `none_stored` to say.
    const refusals: number[] = [];
    const offRefusal = this.events.on("SMSG_INVENTORY_CHANGE_FAILURE", (e: StreamEvent) => {
      if (isDecodeError(e.data) || e.seq <= first.seq) return;
      const d = e.data as InventoryChangeFailureData;
      if (d.result !== 0) refusals.push(d.result);
    });
    try {
      const out = await this.emptyLootWindow(first, first.data as LootWindowData, stored, timeout, item.guid, refusals);
      if (out.status === "none_stored") this.noteActionHint("useItem", "none_stored", out.hint);
      return out;
    } finally {
      offRefusal();
    }
  }

  /**
   * The server's first word on the cast a `useItem` asked for, as a refusal,
   * or `undefined` when the cast began or nothing was heard. The handler
   * answers in the same world tick as the dispatch, often before the ack, so
   * events since `sinceSeq` count. A failure is matched by spell id: a repop
   * alone sends eight `SMSG_CAST_FAILED` for its own spells, which are not this
   * item's answer.
   */
  private async useItemVerdict(
    item: BagSlotItem,
    spellId: number,
    sinceSeq: number | undefined,
    aim: CastAim & { targetGuid?: unknown } = {},
  ): Promise<Extract<UseItemResult, { ok: false }> | undefined> {
    const self = this.state.self.guid;
    const ownCast = (casterGuid: string) => self === undefined || guidKey(casterGuid) === self;
    let verdict: StreamEvent;
    try {
      verdict = await this.waitEvent(
        (e) =>
          (sinceSeq === undefined || e.seq > sinceSeq) &&
          !isDecodeError(e.data) &&
          ((isEvent(e, "SMSG_SPELL_START") && (e.data as SpellStartData).spellId === spellId && ownCast((e.data as SpellStartData).casterGuid)) ||
            (isEvent(e, "SMSG_SPELL_GO") && (e.data as SpellGoData).spellId === spellId && ownCast((e.data as SpellGoData).casterGuid)) ||
            (isEvent(e, "SMSG_CAST_FAILED") && (e.data as CastFailedData).spellId === spellId) ||
            (isEvent(e, "SMSG_INVENTORY_CHANGE_FAILURE") && isOwnInventoryFailure(e.data as InventoryChangeFailureData, item.guid))),
        { timeout: USE_ITEM_VERDICT_MS, description: `the server's answer to using ${item.name ?? `item ${item.itemId}`} (spell ${spellId})` },
      );
    } catch (e) {
      if (e instanceof EventTimeoutError) return undefined;
      throw e;
    }
    const label = JSON.stringify(item.name ?? `item ${item.itemId ?? "?"}`);
    if (isEvent(verdict, "SMSG_CAST_FAILED")) {
      const d = verdict.data as CastFailedData;
      const hint = useItemCastFailedHint(label, spellId, d.result, d.reason, aim);
      this.noteActionHint("useItem", "cast_failed", hint);
      return { ok: false, status: "cast_failed", spellId, result: d.result, reason: d.reason, hint };
    }
    if (isEvent(verdict, "SMSG_INVENTORY_CHANGE_FAILURE")) {
      const code = (verdict.data as InventoryChangeFailureData).result;
      const hint = `${label} was not used: ${inventoryResultText(code) ?? `inventory error ${code}`}`;
      this.noteActionHint("useItem", "refused", hint);
      return { ok: false, status: "refused", result: code, hint };
    }
    return undefined;
  }

  /**
   * `CMSG_TRAINER_LIST` — ask a trainer what it teaches (`SMSG_TRAINER_LIST`).
   * Prefer `trainerList`, which waits for the answer.
   */
  trainerListAsync(target: GuidOrUnit): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "trainerList(npcGuid)", (guid) => this.action({ action: "trainer_list", guid }));
  }

  /**
   * `CMSG_TRAINER_BUY_SPELL` — learn one spell, paid for out of the
   * character's own money. Prefer `buySpell`, which waits for the verdict.
   */
  trainerBuySpellAsync(target: GuidOrUnit, spellId: number): Promise<WithResolved<ActionResponse>> {
    return this.byName(target, "buySpell(npcGuid, spellId)", (guid) =>
      this.action({ action: "trainer_buy_spell", guid, spellId }),
    );
  }

  /**
   * `CMSG_DESTROYITEM`; omit `count` to destroy the whole stack. Takes the
   * `bag`/`slot` pair `state.bag()` lists, or the item's name in place of
   * `bag` (the shared `resolveName`).
   */
  destroyItem(bagOrName: number | string, slot?: number, count?: number): Promise<WithResolved<ActionResponse>> {
    // `destroyItem("Copper Ore", 5)`: with a name, the second argument cannot
    // be a slot, so the number it holds is the count.
    if (typeof bagOrName === "string" && slot !== undefined) {
      count = slot;
      slot = undefined;
    }
    const where = resolveItemSlot(this.state.bag().items, bagOrName, slot, "destroyItem(bagOrName, slot?)", "state.bag()");
    if ("refusal" in where) throw new TypeError(where.refusal);
    return this.action({ action: "destroy_item", bag: where.bag, slot: where.slot, count }).then((ack) => withResolved(where, ack));
  }

  /**
   * `CMSG_REPOP_REQUEST` — release the spirit while dead.
   *
   * The release is the server moving the spirit: `RepopAtGraveyard` teleports
   * it to the graveyard (`MSG_MOVE_TELEPORT_ACK` on the same map,
   * `SMSG_NEW_WORLD` across maps), then sends `SMSG_DEATH_RELEASE_LOC` naming
   * that graveyard, and the ghost flag follows in our own values update a few
   * ms later (the 2026-10-20 party runs: all of it within 12 ms of the
   * dispatch). The ack comes back before any of it is folded, so a caller
   * reading `state.self.position` the moment the call returned read the
   * corpse's spot (rogue, 13:32:42: a Deadmines position while the ghost
   * stood at Sentinel Hill), and a `moveTo` right after it met a corpse. So a
   * release from a corpse waits, bounded by `REPOP_SETTLE_MS`, for its own
   * port, the graveyard marker and the ghost flag, then for the `WB_AREA`
   * naming where it landed. The ack is the answer either way. Nothing is
   * waited for when the cache does not show a corpse: the core ignores a
   * repop from the living or from a ghost, so no release is coming.
   */
  async repop(): Promise<ActionResponse> {
    if (!this.isCorpse()) return this.action({ action: "repop" });
    let released = false;
    const offRelease = this.events.on("SMSG_DEATH_RELEASE_LOC", (e) => {
      if (isDecodeError(e.data)) return;
      if ((e.data as DeathReleaseLocData).map >= 0) released = true;
    });
    let portSeq: number | undefined;
    const offPort = this.events.onAny((e) => {
      if (isOwnPort(e, this.state.self.guid)) portSeq = e.seq;
    });
    const until = Date.now() + REPOP_SETTLE_MS;
    try {
      const ack = await this.action({ action: "repop" });
      const settled = (): boolean => released && portSeq !== undefined && this.state.self.ghost?.value === true;
      const window = until - Date.now();
      if (!settled() && window > 0) {
        try {
          await this.waitEvent(() => settled(), {
            timeout: window,
            includeBuffered: false,
            description: "the release after CMSG_REPOP_REQUEST (the port to the graveyard and the ghost flag)",
          });
        } catch (e) {
          if (!(e instanceof EventTimeoutError)) throw e;
        }
      }
      if (portSeq !== undefined) await this.awaitAreaAfter(portSeq, until);
      return ack;
    } finally {
      offRelease();
      offPort();
    }
  }

  /**
   * `CMSG_RECLAIM_CORPSE` — dispatch only, no waiting and no verdict. Prefer
   * `reclaimCorpse`, which owns the reclaim delay and reports what happened.
   */
  reclaimCorpseAsync(guid?: GuidArg): Promise<ActionResponse> {
    return this.action({
      action: "reclaim_corpse",
      guid: guid === undefined ? undefined : guidArg(guid, "reclaimCorpseAsync(guid)", RECLAIM_ASYNC_USAGE),
    });
  }

  /**
   * Resurrect at your corpse: wait out the server's reclaim delay, send
   * `CMSG_RECLAIM_CORPSE`, and answer with what was observed.
   *
   * The delay is the server's own word, not a constant: `BuildPlayerRepop`
   * sends `SMSG_CORPSE_RECLAIM_DELAY { delayMs }` immediately before it resets
   * the corpse's ghost time, and the state cache keeps the latest one as
   * `state.self.reclaimDelay` — when the reclaim becomes legal — until the
   * resurrect clears it. It is read from there rather than from the event
   * buffer, which a busy stream turns over in well under the delay. When none
   * has been observed — none was owed (the core sends nothing when the delay
   * has already expired) — the call dispatches *immediately* rather than
   * inventing a 30s wait, and lets the retry absorb a too-early refusal. A
   * delay that runs past the call's budget is answered at once as
   * `delay_not_elapsed` with the seconds left, since waiting out the budget
   * would only end in that same answer.
   *
   * Refusals are silent (see `ReclaimCorpseResult`), so the loop re-sends
   * every `attemptTimeout` until the budget runs out, and the verdict is read
   * off `SMSG_DEATH_RELEASE_LOC { map: -1 }` and the character's own health.
   * The refusals no wait can cure — a ghost observed standing well outside
   * the reclaim radius, or outside the dungeon its corpse lies in — are
   * answered as `too_far` and `corpse_in_instance` before anything is sent.
   * The ambient snippet signal aborts every wait here, as everywhere.
   *
   * Every game outcome is a value; the one throw is a refused request — a
   * `WrathRequestError` from the dispatch itself (`no_session`,
   * `not_in_world`) surfaces rather than being folded into `unconfirmed`, so a
   * dead session fails fast instead of retrying into nothing.
   */
  async reclaimCorpse(guid?: GuidArg, options: ReclaimCorpseOptions = {}): Promise<ReclaimCorpseResult> {
    const started = Date.now();
    const deadline = started + (options.timeout ?? 25_000);
    const attemptTimeout = Math.max(100, options.attemptTimeout ?? 2_500);
    const id = guid === undefined ? undefined : guidArg(guid, "reclaimCorpse(guid)", RECLAIM_USAGE);

    /** Own health as the cache last saw it: 0 = dead, 1 = a released ghost, >1 = alive. */
    const health = (): number | undefined => this.state.self.health?.value.current;
    const delayMs = this.state.self.reclaimDelay?.value.delayMs;

    // Pre-flight, so the two states that can never work are named rather than
    // burning the whole budget on a packet the core drops on sight.
    const before = health();
    const facts = (attempts: number): { waitedMs: number; delayMs: number | undefined; attempts: number } => ({
      waitedMs: Date.now() - started,
      delayMs,
      attempts,
    });
    if (before !== undefined && before === 0) {
      return {
        ok: false,
        status: "not_reclaimed",
        ...facts(0),
        reason: "not_released",
        hint:
          "your spirit has not been released, so there is no corpse to run back to — call sdk.repop() " +
          "first, then moveTo(state.self.corpse.value) as a ghost and reclaim",
      };
    }
    if (before !== undefined && before > 1) {
      return {
        ok: false,
        status: "not_reclaimed",
        ...facts(0),
        reason: "not_dead",
        hint: `state.self.health is ${before}, so you are alive and there is nothing to reclaim`,
      };
    }
    // A ghost observed out of reclaim range cannot close the distance by
    // waiting: the reclaim delay and the re-sends both assume it is standing
    // at the corpse. Nothing is sent, and the refusal is the one the loop would
    // have ended on — after its whole budget — with the distance and the way back.
    // A corpse inside a dungeon, asked about from outside it, is the same: the
    // core's `corpse->IsInMap(_player)` drops every reclaim from another map.
    const corpseAt = this.state.self.corpse?.value;
    const here = this.state.self.position?.value;
    // What stands round the corpse now, before anything is sent: a routine
    // that reclaims and fights on at once reads it off whatever it is told.
    const hostileWords = corpseAt === undefined ? undefined : corpseHostiles(this.state, corpseAt);
    const hostiles = hostileWords === undefined ? {} : { corpseHostiles: hostileWords };
    if (
      (corpseAt?.instanceMap !== undefined && here?.map !== corpseAt.instanceMap) ||
      (corpseAt !== undefined &&
        here !== undefined &&
        corpseAt.map === here.map &&
        distance3d(here, corpseAt) > CORPSE_RECLAIM_RADIUS + CORPSE_RECLAIM_SLACK)
    ) {
      return { ok: false, status: "not_reclaimed", ...facts(0), ...this.reclaimRefusal(0, options), ...hostiles };
    }

    // The resurrect is announced by SMSG_DEATH_RELEASE_LOC clearing the marker
    // (map -1). Latched from a subscription rather than a wait, so an answer
    // that lands while the POST is in flight is not missed.
    let released = false;
    const offRelease = this.events.on("SMSG_DEATH_RELEASE_LOC", (e) => {
      if (isDecodeError(e.data)) return;
      if ((e.data as DeathReleaseLocData).map < 0) released = true;
    });
    const alive = (): boolean => released || (health() ?? 0) > 1;

    let attempts = 0;
    try {
      for (;;) {
        this.throwIfAborted("the corpse reclaim delay");
        // Recomputed each pass: a second death mid-call moves the clock.
        const readyAt = this.reclaimReadyAt() ?? Date.now();
        const wait = Math.max(0, readyAt - Date.now());
        // A delay that outlasts the budget cannot be waited into a reclaim:
        // answer now with what is left instead of sleeping to the same refusal.
        if (wait > 0 && readyAt >= deadline) break;
        if (wait > 0) await this.sleepAborting(wait, "a corpse reclaim delay");
        if (Date.now() >= deadline) break;

        attempts++;
        await this.reclaimCorpseAsync(id);
        if (alive()) break;
        const window = Math.min(attemptTimeout, Math.max(0, deadline - Date.now()));
        if (window > 0) {
          try {
            await this.waitEvent(() => alive(), {
              timeout: window,
              includeBuffered: false,
              description:
                "the resurrect after CMSG_RECLAIM_CORPSE (SMSG_DEATH_RELEASE_LOC clearing the marker, " +
                "or your health leaving the ghost's 1) — the core refuses silently",
            });
          } catch (e) {
            if (!(e instanceof EventTimeoutError)) throw e;
          }
        }
        if (alive()) break;
        if (Date.now() >= deadline) break;
      }
    } catch (err) {
      // An abandoned snippet sees only this error, so it says what was
      // waiting, the way an abandoned walk's says how far it got.
      if (err instanceof EventAbortedError) {
        const readyAt = this.reclaimReadyAt();
        const left = readyAt === undefined ? 0 : Math.ceil(Math.max(0, readyAt - Date.now()) / 1000);
        const what =
          left > 0
            ? `waiting out the server's reclaim delay (~${left}s still to run)`
            : `waiting for the resurrect after ${attempts} reclaim${attempts === 1 ? "" : "s"} sent`;
        const note =
          `reclaimCorpse was ${what} when this was abandoned, ${Math.round((Date.now() - started) / 1000)}s into its ` +
          `${Math.round((options.timeout ?? 25_000) / 1000)}s wait. Give it a snippet of its own, or pass a timeout that fits ` +
          "the time the snippet has left, as the second argument: sdk.reclaimCorpse(undefined, { timeout: 20000 }).";
        err.message = `${err.message} — ${note}`;
        (err as { waitAbandon?: string }).waitAbandon = note;
      }
      throw err;
    } finally {
      offRelease();
    }

    if (alive()) {
      await this.awaitAliveFields(deadline, "reclaimCorpse");
      const crowd = corpseAt === undefined ? undefined : creaturesNear(this.state, corpseAt, RECLAIM_CROWD_YARDS);
      return {
        ok: true,
        status: "reclaimed",
        ...facts(attempts),
        ...(crowd === undefined
          ? {}
          : { note: `you came back with ${crowd} within ${RECLAIM_CROWD_YARDS}y of your corpse` }),
        ...hostiles,
      };
    }
    const after = health();
    if (attempts > 0 && after === undefined) {
      return {
        ok: false,
        status: "unconfirmed",
        ...facts(attempts),
        reason: "no_observation",
        hint:
          `${attempts} reclaim${attempts === 1 ? "" : "s"} went out and nothing was observed either way — ` +
          "your own health has not been seen at all, so re-read state.self.health before trying again",
        ...hostiles,
      };
    }
    return { ok: false, status: "not_reclaimed", ...facts(attempts), ...this.reclaimRefusal(attempts, options), ...hostiles };
  }

  /**
   * Why a reclaim was refused, as one reason. The core drops the packet
   * silently in every case, so the cause is read from what a client also has:
   * its own corpse query answer (`state.self.corpse`), the release loc, and
   * the announced reclaim delay. Checked most-specific first so the verdict
   * names the thing to fix rather than the number of packets sent.
   */
  private reclaimRefusal(
    attempts: number,
    options: ReclaimCorpseOptions,
  ): {
    reason: ReclaimCorpseReason;
    distance?: number;
    radius?: number;
    secondsLeft?: number;
    corpse?: CorpseLocation;
    hint: string;
  } {
    const corpse = this.state.self.corpse?.value;
    const pos = this.state.self.position?.value;
    const level = this.state.self.level?.value;
    const healerOption =
      "or spiritHealerActivate(guid) at the graveyard's Spirit Healer (state.units({ name: \"Spirit Healer\" }) once in view; " +
      `state.self.graveyard.value is where it stands), which costs ${spiritHealerCost(level)}`;

    // The server's own "no corpse": the most recent corpse query answered found: false.
    let queryAnsweredNone = false;
    const events = this.events.recent();
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i] as StreamEvent;
      if (!isEvent(e, "MSG_CORPSE_QUERY") || isDecodeError(e.data)) continue;
      queryAnsweredNone = (e.data as CorpseQueryData).found === false;
      break;
    }
    if (corpse === undefined && queryAnsweredNone) {
      return {
        reason: "no_corpse",
        hint:
          "the server says you have no corpse to reclaim (it expired, or a Spirit Healer already took it) — " +
          "the only way back is spiritHealerActivate(guid) at the graveyard's Spirit Healer, which costs " +
          spiritHealerCost(level),
      };
    }
    // Checked before the map and distance below, which would otherwise measure
    // against the entrance the server substitutes for the corpse.
    if (corpse?.instanceMap !== undefined && pos?.map !== corpse.instanceMap) {
      return {
        reason: "corpse_in_instance",
        corpse,
        hint:
          `your corpse is inside the dungeon on map ${corpse.instanceMap}, which a reclaim can't reach from ` +
          `${pos === undefined ? "outside it" : `map ${pos.map}`} — as a ghost, walk into that dungeon's portal and you ` +
          "come back to life at its entrance (half health, no sickness); " +
          `state.self.corpse.value is the server's entrance marker, not the portal itself, ${healerOption}`,
      };
    }
    if (corpse !== undefined && pos !== undefined && corpse.map !== pos.map) {
      return {
        reason: "wrong_map",
        corpse,
        hint:
          `your corpse is on map ${corpse.map} and you are on map ${pos.map}; a reclaim only works on the corpse's map — ` +
          `travel there (moveTo(state.self.corpse.value) once on that map) and reclaim, ${healerOption}`,
      };
    }
    if (corpse !== undefined && pos !== undefined) {
      const distance = Math.round(distance3d(pos, corpse));
      if (distance > CORPSE_RECLAIM_RADIUS) {
        const across = Math.round(distance2d(pos, corpse));
        const dz = Math.round(pos.z - corpse.z);
        // Close across the ground and far in height: the server counts the
        // height, which is the part a map view hides.
        const where =
          across <= CORPSE_RECLAIM_RADIUS
            ? `your corpse at (${fmtXY(corpse)}, z ${Math.round(corpse.z)}) is ${across}y away across the ground but ` +
              `${Math.abs(dz)}y ${dz > 0 ? "below" : "above"} you (you are at z ${Math.round(pos.z)}), ${distance}y in a straight line, ` +
              `and a reclaim only works within ${CORPSE_RECLAIM_RADIUS}y counting the height — `
            : `you are ${distance}y from your corpse at (${fmtXY(corpse)}) and a reclaim only works within ${CORPSE_RECLAIM_RADIUS}y — `;
        return {
          reason: "too_far",
          distance,
          radius: CORPSE_RECLAIM_RADIUS,
          corpse,
          hint:
            where +
            `await sdk.moveTo(state.self.corpse.value) as a ghost, then reclaim again (no durability loss, no sickness), ${healerOption}`,
        };
      }
    }
    const readyAt = this.reclaimReadyAt();
    const left = readyAt === undefined ? 0 : Math.max(0, readyAt - Date.now());
    if (left > 0) {
      const secondsLeft = Math.ceil(left / 1000);
      return {
        reason: "delay_not_elapsed",
        secondsLeft,
        corpse,
        hint:
          attempts === 0
            ? `the server's corpse reclaim delay outlasted this call's ${Math.round((options.timeout ?? 25_000) / 1000)}s budget ` +
              `(~${secondsLeft}s still to run) — nothing was sent; call it again, or pass a larger timeout from a background routine ` +
              "(sdk.reclaimCorpse(undefined, { timeout: 60000 }))"
            : `the reclaim delay has ~${secondsLeft}s still to run, so the core dropped the reclaim — call it again after that`,
      };
    }
    return {
      reason: "still_ghost",
      corpse,
      hint:
        "you are still a ghost and nothing observed explains the refusal" +
        (corpse === undefined ? " (no corpse position has been observed yet — check state.self.corpse)" : "") +
        ` — the core drops a reclaim further than ${CORPSE_RECLAIM_RADIUS}y from the corpse (height counts), before the delay elapses, ` +
        `or on another map; stand on the corpse and call it again, ${healerOption}`,
    };
  }

  /**
   * After an own teleport (the event at `portSeq`), wait for the zone and
   * area that name where it landed: the module's `WB_AREA` follows the
   * server's `MSG_MOVE_TELEPORT_ACK` by a world tick (the 2026-10-20 party
   * runs: 2-14 ms), and a read in between names the place it left. `WB_AREA`
   * is sent only on a change, so a port within one area sends none: the wait
   * is bounded by `AREA_AFTER_PORT_MS` as well as by `until`, the helper's
   * own deadline, which it never runs past. It never throws.
   */
  private async awaitAreaAfter(portSeq: number, until: number): Promise<void> {
    const named = (): boolean => (this.state.self.area?.seq ?? -1) > portSeq;
    if (named()) return;
    const window = Math.min(AREA_AFTER_PORT_MS, until - Date.now());
    if (window <= 0) return;
    try {
      await this.waitEvent(() => named(), {
        timeout: window,
        includeBuffered: false,
        description: "the WB_AREA naming where a teleport landed",
      });
    } catch {
      // A timeout or an abort ends only this tail: the verdict it follows
      // already happened, and the cache's own names are what is left.
    }
  }

  /**
   * After a resurrect's first word (`SMSG_DEATH_RELEASE_LOC { map: -1 }`),
   * wait for our own values update to show the character alive — the ghost
   * flag clear and health above a ghost's 1 — so a caller reading
   * `state.self` the moment the helper returns does not see the ghost. The
   * server sends it a few ms after the marker (reference run 2026-10-20:
   * 2–15 ms, 10 of 10 reclaims). Bounded by `until`, the helper's own
   * deadline, which it never runs past; health never observed
   * at all is nothing to wait for. The verdict stands either way: the
   * marker clearing is the server saying the resurrect happened.
   */
  private async awaitAliveFields(until: number, helper: string): Promise<void> {
    const self = this.state.self;
    if (self.health === undefined) return;
    const aliveNow = (): boolean => (self.health?.value.current ?? 0) > 1 && self.ghost?.value !== true;
    if (aliveNow()) return;
    const window = until - Date.now();
    if (window <= 0) return;
    try {
      await this.waitEvent(() => aliveNow(), {
        timeout: window,
        includeBuffered: false,
        description: `${helper}'s resurrect reaching our own fields (health above 1, the ghost flag clear)`,
      });
    } catch (e) {
      if (!(e instanceof EventTimeoutError)) throw e;
    }
  }

  /**
   * When a reclaim becomes legal (epoch ms), from the server's latest delay
   * as the cache holds it (`state.self.reclaimDelay`); undefined when none has
   * been observed since the last resurrect. Never later than a full delay from
   * now, so a stamp from a clock running ahead cannot stretch the wait.
   */
  private reclaimReadyAt(): number | undefined {
    const delay = this.state.self.reclaimDelay?.value;
    return delay === undefined ? undefined : Math.min(delay.readyAt, Date.now() + delay.delayMs);
  }

  /**
   * `sleep`, bounded by the ambient signal: rejects with `EventAbortedError`
   * (saying it was `waitingFor` this) when the snippet is abandoned.
   */
  private sleepAborting(ms: number, waitingFor: string): Promise<void> {
    const signal = this.currentSignal();
    if (signal === undefined) return sleep(ms);
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new EventAbortedError(signal.reason, waitingFor));
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      function onAbort(): void {
        clearTimeout(timer);
        reject(new EventAbortedError(signal?.reason, waitingFor));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Accept the pending resurrection offer (`state.pendingResurrect`, from
   * `SMSG_RESURRECT_REQUEST`) with `CMSG_RESURRECT_RESPONSE`, the answer a
   * client's dialog sends, and wait for the resurrect. The server moves the
   * character to the caster and resurrects it there; the verdict is read off
   * `SMSG_DEATH_RELEASE_LOC { map: -1 }`. Nothing is sent without an offer.
   * Declining is the same opcode with status 0, through `raw`.
   */
  async acceptResurrection(options: AcceptResurrectionOptions = {}): Promise<AcceptResurrectionResult> {
    const offer = this.state.pendingResurrect;
    if (offer === undefined) {
      const hint =
        "nobody is offering to resurrect you (state.pendingResurrect is undefined): an offer arrives as " +
        "SMSG_RESURRECT_REQUEST when someone casts a resurrection on you while you are dead";
      this.noteActionHint("acceptResurrection", "no_offer", hint);
      return { ok: false, status: "no_offer", hint };
    }
    let released = false;
    const offRelease = this.events.on("SMSG_DEATH_RELEASE_LOC", (e) => {
      if (isDecodeError(e.data)) return;
      if ((e.data as DeathReleaseLocData).map < 0) released = true;
    });
    const timeout = options.timeout ?? 15_000;
    const started = Date.now();
    try {
      await this.raw("CMSG_RESURRECT_RESPONSE", [{ guid: offer.casterGuid }, { u8: 1 }]);
      if (!released) {
        try {
          await this.waitEvent(() => released, {
            timeout,
            includeBuffered: false,
            description: "the resurrect after CMSG_RESURRECT_RESPONSE (SMSG_DEATH_RELEASE_LOC clearing the marker)",
          });
        } catch (e) {
          if (!(e instanceof EventTimeoutError)) throw e;
        }
      }
    } finally {
      offRelease();
    }
    if (released) {
      await this.awaitAliveFields(started + timeout, "acceptResurrection");
      return { ok: true, status: "resurrected", casterGuid: offer.casterGuid };
    }
    const hint =
      `the accept was sent but no resurrection was observed within ${Math.round(timeout / 1000)}s — the server ` +
      "ignores it silently when you are already alive or the offer was replaced by another; re-read " +
      "state.self.health and state.pendingResurrect";
    this.noteActionHint("acceptResurrection", "unconfirmed", hint);
    return { ok: false, status: "unconfirmed", casterGuid: offer.casterGuid, hint };
  }

  /**
   * `CMSG_SPIRIT_HEALER_ACTIVATE` — resurrect at the graveyard's spirit healer
   * when the corpse is unreachable. Costs durability and applies resurrection
   * sickness. The resurrected character is then moved to the graveyard
   * nearest its corpse when that is not the one nearest it (the result's
   * `position` says where). The verdict is read off `SMSG_DEATH_RELEASE_LOC { map: -1 }`,
   * which every resurrection sends first. The core drops the packet without a
   * word when the healer is out of interact range, so silence is answered as
   * `unconfirmed` with the distance the cached positions give.
   */
  spiritHealerActivate(target: GuidOrUnit, options: SpiritHealerOptions = {}): Promise<WithResolved<SpiritHealerResult>> {
    return this.byName(target, "spiritHealerActivate(guid)", async (guid) => {
      const far = this.outOfReach(guid, "spirit healer");
      if (far !== undefined) {
        this.noteActionHint("spiritHealerActivate", "too_far", far.hint);
        return { ok: false, status: "too_far", distance: far.distance, hint: far.hint } as const;
      }
      let released = false;
      const offRelease = this.events.on("SMSG_DEATH_RELEASE_LOC", (e) => {
        if (isDecodeError(e.data)) return;
        if ((e.data as DeathReleaseLocData).map < 0) released = true;
      });
      // The port to the corpse's graveyard, when the server makes one: the
      // zone and area that name where it landed come on the WB_AREA after it.
      let portSeq: number | undefined;
      const offPort = this.events.onAny((e) => {
        if (isOwnPort(e, this.state.self.guid)) portSeq = e.seq;
      });
      const timeout = options.timeout ?? 5000;
      const started = Date.now();
      // The distance a silence is explained with is the one at dispatch, when
      // the server judged the range. Read at the end of the wait, a ghost
      // walked out of the healer's sight meanwhile had lost it with the
      // healer's out-of-range block (paladin, 14:17:13: the healer 17y away
      // three seconds before, "no observed position for that guid" after).
      const measuredAtSend = distanceToUnit(this.state, guid);
      try {
        await this.action({ action: "spirit_healer_activate", guid });
        if (!released) {
          try {
            await this.waitEvent(() => released, {
              timeout,
              includeBuffered: false,
              description: "the resurrect after CMSG_SPIRIT_HEALER_ACTIVATE (SMSG_DEATH_RELEASE_LOC clearing the marker)",
            });
          } catch (e) {
            if (!(e instanceof EventTimeoutError)) throw e;
          }
        }
      } finally {
        offRelease();
        if (!released) offPort();
      }
      if (released) {
        try {
          await this.awaitAliveFields(started + timeout, "spiritHealerActivate");
        } finally {
          offPort();
        }
        if (portSeq !== undefined) await this.awaitAreaAfter(portSeq, started + timeout);
        const self = this.state.self;
        return {
          ok: true,
          status: "resurrected",
          position: self.position?.value,
          zone: self.zone?.value.name || undefined,
          area: self.area?.value.name || undefined,
        } as const;
      }
      const measured = measuredAtSend ?? distanceToUnit(this.state, guid);
      const distance = measured === undefined ? undefined : Math.round(measured);
      const hint = spiritHealerSilence(distance, timeout);
      this.noteActionHint("spiritHealerActivate", "unconfirmed", hint);
      return { ok: false, status: "unconfirmed", distance, hint } as const;
    });
  }

  /**
   * The stock client's Help → "I'm stuck", confirmed by calling it twice
   * (operator decision, 2026-10-28). The first call sends nothing and
   * answers `confirm`, saying what the server will do from the state the
   * cache shows now; a second call within `UNSTUCK_CONFIRM_MS` sends what
   * the button sends, `CMSG_CAST_SPELL` of Stuck (`STUCK_SPELL`) with no
   * target, and waits for the outcome: the cast's start and go (or the
   * server's refusal), then the teleport `Spell::EffectStuck` makes — a
   * same-map `MSG_MOVE_TELEPORT_ACK`, or `SMSG_NEW_WORLD` for a Hearthstone
   * home on another map — and the `WB_AREA` naming where it landed. Each send
   * spends the confirmation; a call after the window has lapsed asks again.
   *
   * Stuck may be cast while dead, so this is not refused for a ghost or a
   * body (nor is `castSpell(7355)`, the one spell `castSpell` sends dead):
   * the cast goes through the same handler a client's would, and the server
   * decides.
   */
  async unstuck(options: UnstuckOptions = {}): Promise<UnstuckResult> {
    const now = Date.now();
    if (this.unstuckArmedUntil === undefined || now > this.unstuckArmedUntil) {
      this.unstuckArmedUntil = now + UNSTUCK_CONFIRM_MS;
      const hint = unstuckConfirmText(this.state, this.isCorpse());
      this.noteActionHint("unstuck", "confirm", hint);
      return { ok: false, status: "confirm", hint };
    }
    this.unstuckArmedUntil = undefined;
    // The confirm line still waiting in the harness block would tell the
    // model nothing was sent once this sends: drop it.
    this.actionHints.delete(`unstuck:confirm:${this.originOf?.() ?? ""}`);
    const wasCorpse = this.isCorpse();
    const timeout = options.timeout ?? 20_000;
    const deadline = now + timeout;
    const own = (caster: string): boolean => this.state.self.guid === undefined || guidKey(caster) === this.state.self.guid;
    let portSeq: number | undefined;
    const offPort = this.events.onAny((e) => {
      if (isOwnPort(e, this.state.self.guid)) portSeq = e.seq;
    });
    const unconfirmed = (hint: string): UnstuckResult => {
      this.noteActionHint("unstuck", "unconfirmed", hint);
      return { ok: false, status: "unconfirmed", hint };
    };
    try {
      // The cast's words, matched by spell id: the handler answers in the
      // same world tick as the dispatch, often before the ack, so events
      // since `from` count. A `dont_report` failure is the server's own
      // silent cancel, not a refusal a client shows.
      let from = this.events.recent(1)[0]?.seq;
      const castWord = (e: StreamEvent): boolean => {
        if ((from !== undefined && e.seq <= from) || isDecodeError(e.data)) return false;
        if (isEvent(e, "SMSG_SPELL_START")) return (e.data as SpellStartData).spellId === STUCK_SPELL && own((e.data as SpellStartData).casterGuid);
        if (isEvent(e, "SMSG_SPELL_GO")) return (e.data as SpellGoData).spellId === STUCK_SPELL && own((e.data as SpellGoData).casterGuid);
        if (isEvent(e, "SMSG_CAST_FAILED")) {
          const d = e.data as CastFailedData;
          return d.spellId === STUCK_SPELL && d.reason !== "dont_report";
        }
        if (isEvent(e, "SMSG_SPELL_FAILURE")) {
          const d = e.data as SpellFailureData;
          return d.spellId === STUCK_SPELL && d.reason !== "dont_report" && own(d.casterGuid);
        }
        return false;
      };
      const wait = async (ms: number, description: string): Promise<StreamEvent | undefined> => {
        try {
          return await this.waitEvent(castWord, { timeout: Math.max(1, ms), description });
        } catch (e) {
          if (e instanceof EventTimeoutError) return undefined;
          throw e;
        }
      };
      await this.dispatchCast(STUCK_SPELL, undefined);
      let verdict = await wait(Math.min(CAST_VERDICT_MS, deadline - Date.now()), "the server's answer to the Stuck cast (spell 7355)");
      if (verdict === undefined) {
        return unconfirmed(
          `no answer to the Stuck cast arrived within ${Math.round(CAST_VERDICT_MS / 1000)}s; re-read state.self.position before trying again`,
        );
      }
      if (isEvent(verdict, "SMSG_SPELL_START")) {
        from = verdict.seq;
        verdict = await wait(deadline - Date.now(), "the end of the Stuck cast (SMSG_SPELL_GO, or its failure)");
        if (verdict === undefined) {
          return unconfirmed(
            `the Stuck cast began but neither went off nor failed within ${Math.round(timeout / 1000)}s; re-read state.self.position`,
          );
        }
      }
      if (!isEvent(verdict, "SMSG_SPELL_GO")) {
        const d = verdict.data as CastFailedData | SpellFailureData;
        const hint = unstuckFailedHint(d.reason, d.result);
        this.noteActionHint("unstuck", "cast_failed", hint);
        return { ok: false, status: "cast_failed", result: d.result, reason: d.reason, hint };
      }
      if (portSeq === undefined) {
        try {
          const port = await this.waitEvent((e) => portSeq !== undefined || isOwnPort(e, this.state.self.guid), {
            timeout: Math.max(1, deadline - Date.now()),
            includeBuffered: false,
            description: "the teleport Stuck makes (MSG_MOVE_TELEPORT_ACK or SMSG_NEW_WORLD)",
          });
          if (portSeq === undefined && isOwnPort(port, this.state.self.guid)) portSeq = port.seq;
        } catch (e) {
          if (!(e instanceof EventTimeoutError)) throw e;
        }
      }
      if (portSeq === undefined) {
        return unconfirmed(
          `Stuck went off but no move was observed within ${Math.round(timeout / 1000)}s: the server moves no one on a flight, ` +
            "and a ghost only where a graveyard serves the zone; re-read state.self.position",
        );
      }
      // A body's release lands its ghost flag a few ms after the port, as
      // `repop` waits for; a caller reading `state.self` next sees the ghost.
      const ghostWindow = Math.min(REPOP_SETTLE_MS, deadline - Date.now());
      if (wasCorpse && this.state.self.ghost?.value !== true && ghostWindow > 0) {
        try {
          await this.waitEvent(() => this.state.self.ghost?.value === true, {
            timeout: ghostWindow,
            includeBuffered: false,
            description: "the ghost flag after Stuck released the body",
          });
        } catch (e) {
          if (!(e instanceof EventTimeoutError)) throw e;
        }
      }
      await this.awaitAreaAfter(portSeq, deadline);
      const self = this.state.self;
      return {
        ok: true,
        status: "moved",
        position: self.position?.value,
        zone: self.zone?.value.name || undefined,
        area: self.area?.value.name || undefined,
      };
    } finally {
      offPort();
    }
  }

  /**
   * Ask the module for the class talent tree (the `talent_tree` action); the
   * answer is the `WB_TALENT_TREE` event. Prefer `queryTalentTree`, which
   * waits for it and returns `state.talentTree()`.
   */
  talentTreeAsync(): Promise<ActionResponse> {
    return this.action({ action: "talent_tree" });
  }

  /**
   * The character's class talent frame as a client draws it from its own
   * Talent.dbc / TalentTab.dbc: per tab, each talent's id, name, grid
   * position, max rank, rank spells and prerequisite, with `pointsSpent`
   * merged from the last `SMSG_TALENTS_INFO` and the unspent points. The
   * tree is static for a class, so one call per session is enough;
   * `state.talentTree()` stays current as points are spent.
   */
  async queryTalentTree(options: TalentTreeOptions = {}): Promise<TalentTree> {
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.talentTreeAsync();
    await this.waitEvent(
      (e) => isEvent(e, "WB_TALENT_TREE") && !isDecodeError(e.data) && (sinceSeq === undefined || e.seq > sinceSeq),
      { timeout: options.timeout ?? 10_000, description: "the WB_TALENT_TREE answering talent_tree" },
    );
    const tree = this.state.talentTree();
    if (tree === undefined) throw new Error("queryTalentTree: WB_TALENT_TREE arrived but the state cache holds no tree");
    return tree;
  }

  /**
   * Unlearn every talent at a class trainer, the way a client does it: open
   * the trainer's gossip menu, choose the unlearn option ("I wish to unlearn
   * my talents." by default), answer the server's `MSG_TALENT_WIPE_CONFIRM`
   * (which names the cost) by echoing it, and read the verdict off the
   * `SMSG_TALENTS_INFO` that follows. The cost is charged by the server and
   * shows on `state.money`; it rises with every reset (the client's
   * "next reset will cost" is not on the wire).
   *
   * Throws (nothing further dispatched) when the menu has no such option.
   * The refusal — nothing to reset, or not enough money — is a value: the
   * handler answers the echo with a guid-0 confirm and nothing else.
   */
  async resetTalents(npcGuid: GuidOrUnit, options: ResetTalentsOptions = {}): Promise<WithResolved<ResetTalentsResult>> {
    return this.byName(npcGuid, "resetTalents(npcGuid)", async (id) => {
      const far = this.outOfReach(id, "trainer");
      if (far !== undefined) {
        this.noteActionHint("resetTalents", "too_far", far.hint);
        return { ok: false, status: "too_far", distance: far.distance, hint: far.hint };
      }
      const timeout = options.timeout ?? 10_000;
      const sinceSeq = this.events.recent(1)[0]?.seq;
      await this.gossipHello(id);
      const menuEvent = await this.waitEvent(
        (e) =>
          isEvent(e, "SMSG_GOSSIP_MESSAGE") &&
          !isDecodeError(e.data) &&
          guidKey((e.data as GossipMessageData).guid) === id &&
          (sinceSeq === undefined || e.seq > sinceSeq),
        { timeout, description: `the trainer's menu (SMSG_GOSSIP_MESSAGE) for ${id}` },
      );
      const menu = menuEvent.data as GossipMessageData;
      let choice: { menuId: number; optionId: number };
      if (options.option !== undefined) {
        choice = this.resolveGossipOption(id, options.option);
      } else {
        const unlearn = menu.options.filter((o) => /unlearn/i.test(o.text));
        if (unlearn.length !== 1) {
          const hint =
            `the menu that opened has ${unlearn.length === 0 ? "no" : unlearn.length} option(s) mentioning "unlearn" — ` +
            `a respec needs a class trainer for your own class (state.units({ role: "trainer" })). Pass { option } to ` +
            `pick one of: ` + menu.options.map((o) => `${o.optionId}:${JSON.stringify(o.text)}`).join(", ");
          this.noteActionHint("resetTalents", "no_option", hint);
          return { ok: false, status: "no_option", hint };
        }
        choice = { menuId: menu.menuId, optionId: unlearn[0]!.optionId };
      }
      await this.gossipSelect(id, choice.menuId, choice.optionId);
      const isConfirm = (e: StreamEvent) => isEvent(e, "MSG_TALENT_WIPE_CONFIRM") && !isDecodeError(e.data);
      const confirm = await this.waitEvent((e) => isConfirm(e) && e.seq > menuEvent.seq, {
        timeout,
        description: `the trainer's confirm (MSG_TALENT_WIPE_CONFIRM) from ${id}`,
      });
      const ask = confirm.data as TalentWipeConfirmData;
      if (ask.nothingToReset) {
        const hint = "the trainer offered no reset: there are no talents to unlearn (state.talents().talents is empty)";
        this.noteActionHint("resetTalents", "refused", hint);
        return { ok: false, status: "refused", cost: 0, hint };
      }
      await this.raw("MSG_TALENT_WIPE_CONFIRM", [{ guid: id }]);
      const verdict = await this.waitEvent(
        (e) =>
          e.seq > confirm.seq &&
          ((isEvent(e, "SMSG_TALENTS_INFO") && !isDecodeError(e.data) && !(e.data as TalentsInfoData).pet) || isConfirm(e)),
        { timeout, description: `the SMSG_TALENTS_INFO (or a refusal) after confirming the reset with ${id}` },
      );
      if (isConfirm(verdict)) {
        const hint =
          `the server refused the reset (cost ${ask.cost} copper): nothing to unlearn, or not enough money ` +
          `(state.money is ${this.state.money?.value ?? "unobserved"})`;
        this.noteActionHint("resetTalents", "refused", hint);
        return { ok: false, status: "refused", cost: ask.cost, hint };
      }
      const talents = this.state.talents();
      if (talents === undefined) throw new Error("resetTalents: SMSG_TALENTS_INFO arrived but the state cache holds no talent state");
      return { ok: true, status: "reset", cost: ask.cost, talents };
    });
  }

  // ------------------------------------------------------------------ pets

  /**
   * The pet the control bar is for, or the refusal to send anything. "There is
   * no pet" is a state of the world, not a caller mistake, so it is a value
   * with a hint the harness delivers — the same shape as `moveTo`'s
   * `unknown_target`.
   */
  private petGuidOrRefuse(what: string): { guid: string } | { refusal: PetActionResult } {
    const pet = this.state.pet();
    if (pet !== undefined) return { guid: pet.guid };
    return { refusal: this.petRefusal(what, "no_pet",
      `there is no pet (state.pet() is undefined) — summon one first (a warlock's Summon Imp, a hunter's Call Pet) ` +
      `and wait for its control bar, SMSG_PET_SPELLS`) };
  }

  /** Record a pet refusal on the harness channel and return it as the call's value. */
  private petRefusal(action: string, status: PetRefusalStatus, hint: string): PetActionResult {
    this.noteActionHint(action, status, hint);
    return { ok: false, status, hint };
  }

  /** `CMSG_PET_ACTION` with one action-bar button: `data` is `action | type << 24` as the wire packs it. */
  private async petAction(petGuid: string, action: number, type: number, targetGuid: string = "0"): Promise<PetActionResult> {
    const ack = await this.raw("CMSG_PET_ACTION", [{ guid: petGuid }, { u32: ((action & 0x00ffffff) | (type << 24)) >>> 0 }, { guid: targetGuid }]);
    return { ok: true, status: "sent", ack };
  }

  /**
   * Order the pet to attack a unit (the "Attack" button: `CMSG_PET_ACTION`
   * with `COMMAND_ATTACK`). `sent` is an ack, not a verdict: the order landing
   * shows as `SMSG_ATTACKSTART` from the pet's guid at the target (a ranged
   * pet such as an imp with Firebolt autocast off then stands there — no
   * swing follows; `petCast` or autocast is what makes it fight), its swings
   * as `SMSG_ATTACKERSTATEUPDATE` from its guid, a refusal as
   * `SMSG_PET_ACTION_FEEDBACK` (`petFeedbackText`). One refusal is silent: a
   * passive pet (`state.pet().reaction === "passive"`, which is how a fresh
   * summon arrives) ignores the order with no packet at all — the core's
   * PetAI::CanAIAttack answers false for REACT_PASSIVE before the command
   * flag is set. `petReact("defensive")` first.
   */
  async petAttack(target: GuidOrUnit): Promise<WithResolved<PetActionResult>> {
    const pet = this.petGuidOrRefuse("petAttack");
    if ("refusal" in pet) return pet.refusal;
    return this.byName(target, "petAttack(target)", (guid) => this.petAction(pet.guid, 2, 0x07, guid));
  }

  /** Order the pet to follow you (the "Follow" button). Ack-only: no packet answers it, so the ack folds `state.pet().command`. */
  async petFollow(): Promise<PetActionResult> {
    const pet = this.petGuidOrRefuse("petFollow");
    if ("refusal" in pet) return pet.refusal;
    return this.petCommand(pet.guid, 1);
  }

  /** Order the pet to stay where it is (the "Stay" button). Ack-only, folded like `petFollow`. */
  async petStay(): Promise<PetActionResult> {
    const pet = this.petGuidOrRefuse("petStay");
    if ("refusal" in pet) return pet.refusal;
    return this.petCommand(pet.guid, 0);
  }

  /** A follow/stay command button, with the ack folded into the bar's command state. */
  private async petCommand(petGuid: string, command: number): Promise<PetActionResult> {
    const sent = await this.petAction(petGuid, command, 0x07);
    const last = this.events.recent(1)[0];
    this.state.petCommanded({ commandState: command }, last?.seq ?? 0, last?.ts ?? Date.now());
    return sent;
  }

  /**
   * Set the pet's react state: `"passive"`, `"defensive"` or `"aggressive"`
   * (the react buttons), case-insensitive and whitespace-tolerant. Ack-only.
   */
  async petReact(reaction: string): Promise<PetActionResult> {
    const key = String(reaction).trim().toLowerCase();
    const state = ({ passive: 0, defensive: 1, aggressive: 2 } as Record<string, number>)[key];
    if (state === undefined) {
      return this.petRefusal("petReact", "unknown_reaction",
        `${JSON.stringify(reaction)} is not a react state — pass "passive", "defensive" or "aggressive" ` +
        `(the pet's current one is state.pet().reaction)`);
    }
    const pet = this.petGuidOrRefuse("petReact");
    if ("refusal" in pet) return pet.refusal;
    const sent = await this.petAction(pet.guid, state, 0x06);
    // No packet answers a react change; the ack folds it (state.petCommanded).
    const last = this.events.recent(1)[0];
    this.state.petCommanded({ reactState: state }, last?.seq ?? 0, last?.ts ?? Date.now());
    return sent;
  }

  /**
   * Have the pet — or the vehicle or possessed unit the character controls,
   * whose bar `state.pet()` then is — cast one of its own spells, by name
   * (`state.pet().spells`, case-insensitive exact, else a unique substring)
   * or by id, at a unit, at a ground point (a cannon's shot) or at nothing.
   * The pet frame's button, `CMSG_PET_ACTION` with the spell, for a unit or
   * no target; `CMSG_PET_CAST_SPELL` with the point for a ground target.
   * Ack-only; a refusal arrives as `SMSG_PET_CAST_FAILED`.
   */
  async petCast(spell: string | number, target?: GuidOrUnit | MovePoint): Promise<WithResolved<PetActionResult>> {
    const pet = this.petGuidOrRefuse("petCast");
    if ("refusal" in pet) return pet.refusal;
    const book = this.state.pet()?.spells ?? [];
    const list = book.map((s) => `${s.spellId}:${JSON.stringify(s.name ?? "?")}`).join(", ");
    let known: PetSpellEntry | undefined;
    if (typeof spell === "number") {
      known = book.find((s) => s.spellId === spell);
    } else {
      const named = book.filter((s) => s.name !== undefined);
      const hit = resolveName(spell, named, (s) => s.name);
      if (hit.kind === "many") {
        return this.petRefusal("petCast", "ambiguous_spell",
          `${JSON.stringify(spell)} matches ${hit.candidates.length} of the pet's spells ` +
          `(${hit.candidates.map((s) => `${s.spellId}:${JSON.stringify(s.name ?? "?")}`).join(", ")}) — pass the exact name or the spell id`);
      }
      known = hit.kind === "one" ? hit.value : undefined;
    }
    if (known === undefined) {
      return this.petRefusal("petCast", "unknown_spell",
        `the pet does not know ${JSON.stringify(spell)} — its book is [${list}] (state.pet().spells)`);
    }
    if (known.passive) {
      return this.petRefusal("petCast", "passive_spell",
        `${known.name ?? known.spellId} is a passive the pet always has, so there is nothing to cast — the ` +
        `castable rows in state.pet().spells are the ones with passive: false`);
    }
    // The button as the bar carries it (a possessed unit's buttons are typed
    // ACT_PASSIVE, 0x01, and still cast: `HandlePetActionHelper` takes 0x01,
    // 0x81 and 0xC1 alike); a spell only in the `spells` list is sent as a
    // castable button, 0x81.
    const button = this.state.pet()?.actionBar.find((b) => b.spellId === known.spellId)?.type ?? 0x81;
    if (target === undefined) return this.petAction(pet.guid, known.spellId, button, "0");
    if (typeof target === "object" && !("guid" in target)) {
      // A ground target (a cannon's shot, a vehicle's area spell): the bar's
      // button cannot carry a point, so the cast is `CMSG_PET_CAST_SPELL`, the
      // opcode a client sends from a controlled unit's bar with a cursor
      // target — u64 caster, u8 cast count, u32 spell, u8 cast flags, then
      // SpellCastTargets as `CMSG_CAST_SPELL` carries them
      // (`SpellCastTargets::Read`): TARGET_FLAG_DEST_LOCATION, a packed
      // transport guid of 0 and the point. The handler takes it for a pet or a
      // charmed/possessed unit alike (`HandlePetCastSpellOpcode`).
      const ack = await this.raw("CMSG_PET_CAST_SPELL", [
        { guid: pet.guid },
        { u8: 1 },
        { u32: known.spellId },
        { u8: 0 },
        { u32: TARGET_FLAG_DEST_LOCATION },
        { packedGuid: "0" },
        { f32: target.x },
        { f32: target.y },
        { f32: target.z },
      ]);
      return { ok: true, status: "sent", ack };
    }
    return this.byName(target, "petCast(spell, target)", (guid) => this.petAction(pet.guid, known.spellId, button, guid));
  }

  /**
   * Send the pet away the way a client does: a hunter casts Dismiss Pet
   * (spell 2641, from the spellbook — the pet stays in the stable and can
   * be called back), any other pet gets the "Abandon" command, which for a
   * warlock's demon or a temporary summon just dismisses it. Ack-only; the
   * bar removal is `SMSG_PET_SPELLS` with `removed: true`, after which
   * `state.pet()` is undefined.
   */
  async petDismiss(): Promise<PetActionResult> {
    const pet = this.petGuidOrRefuse("petDismiss");
    if ("refusal" in pet) return pet.refusal;
    if (this.state.bookSpell(2641) !== undefined) {
      const ack = await this.dispatchCast(2641, undefined);
      return { ok: true, status: "sent", ack };
    }
    return this.petAction(pet.guid, 3, 0x07);
  }

  // ---------------------------------------------------------------- group

  /**
   * Invite a player by name (`CMSG_GROUP_INVITE`) and return the server's
   * verdict (`SMSG_PARTY_COMMAND_RESULT` for the invite). `invited` means the
   * invitation was delivered, not accepted: the other side's answer shows up
   * as `SMSG_GROUP_LIST` (accepted, `state.group().inGroup`) or
   * `SMSG_GROUP_DECLINE` (`state.group().lastDecline`).
   */
  async inviteToGroup(name: string, options: GroupOptions = {}): Promise<InviteResult> {
    const who = String(name).trim();
    if (who.length === 0) throw new TypeError("inviteToGroup(name): name is empty — pass the other character's name as the client would type it");
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_GROUP_INVITE", [{ cstring: who }, { u32: 0 }]);
    const event = await this.waitEvent(
      (e) =>
        isEvent(e, "SMSG_PARTY_COMMAND_RESULT") &&
        !isDecodeError(e.data) &&
        (e.data as PartyCommandResultData).operation === 0 &&
        (sinceSeq === undefined || e.seq > sinceSeq),
      { timeout: options.timeout ?? 10_000, description: `the SMSG_PARTY_COMMAND_RESULT answering inviteToGroup(${JSON.stringify(who)})` },
    );
    const d = event.data as PartyCommandResultData;
    if (d.result === 0) return { ok: true, status: "invited", name: who };
    const hint = `the server refused the invite: ${partyResultText(d.result)}`;
    this.noteActionHint("inviteToGroup", "refused", hint);
    return { ok: false, status: "refused", name: who, result: d.result, hint };
  }

  /**
   * Accept the pending invitation (`CMSG_GROUP_ACCEPT`) and return the party
   * once the server lists it (`SMSG_GROUP_LIST`). With no pending invite in
   * `state.group()` nothing is sent and the answer is `no_offer`, as
   * `acceptResurrection`'s is with no offer, saying whether you are already
   * in a group (`inGroup`): a member of a party formed before the run
   * accepting by habit is told so, not thrown at.
   */
  async acceptGroupInvite(options: GroupOptions = {}): Promise<GroupState | AcceptGroupInviteRefusal> {
    const group = this.state.group();
    if (group?.pendingInvite === undefined) {
      const inGroup = group?.inGroup === true;
      const hint = inGroup
        ? "no group invitation is pending, and you are already in a group (state.group().inGroup): there is nothing to accept; nothing was sent"
        : "no group invitation is pending (state.group()?.pendingInvite is undefined): nobody has invited you, or the invite already expired; nothing was sent";
      this.noteActionHint("acceptGroupInvite", "no_offer", hint);
      return { ok: false, status: "no_offer", inGroup, hint };
    }
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_GROUP_ACCEPT", [{ u32: 0 }]);
    await this.waitEvent(
      (e) => isEvent(e, "SMSG_GROUP_LIST") && !isDecodeError(e.data) && !(e.data as GroupListData).left && (sinceSeq === undefined || e.seq > sinceSeq),
      { timeout: options.timeout ?? 10_000, description: "the SMSG_GROUP_LIST after accepting the invite" },
    );
    return this.state.group()!;
  }

  /** Decline the pending invitation (`CMSG_GROUP_DECLINE`). Ack-only. */
  declineGroupInvite(): Promise<RawActionResponse> {
    return this.raw("CMSG_GROUP_DECLINE", "");
  }

  /**
   * Leave the party (`CMSG_GROUP_DISBAND`, which is also what a leader's
   * "leave" sends) and return the party state once the server confirms
   * (`SMSG_GROUP_LIST` in its left form, or `SMSG_GROUP_DESTROYED`).
   */
  async leaveGroup(options: GroupOptions = {}): Promise<GroupState> {
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_GROUP_DISBAND", "");
    await this.waitEvent(
      (e) =>
        (sinceSeq === undefined || e.seq > sinceSeq) &&
        ((isEvent(e, "SMSG_GROUP_LIST") && !isDecodeError(e.data) && (e.data as GroupListData).left) || isEvent(e, "SMSG_GROUP_DESTROYED")),
      { timeout: options.timeout ?? 10_000, description: "the SMSG_GROUP_LIST / SMSG_GROUP_DESTROYED after leaving the group" },
    );
    return this.state.group()!;
  }

  // ----------------------------------------------------------------- mail

  /**
   * The sentence every mail call says when no frame is open. One text, whether
   * it reaches the model as this call's `no_mailbox` value or (for `mailList`,
   * which has no union to answer with) as the thrown message.
   */
  private static readonly NO_MAILBOX =
    'no mailbox frame is open — call openMailbox(mailbox) on a mailbox game object in view ' +
    '(state.units({ type: "gameObject" }) has goType "mailbox") and stay within reach of it';

  /** The mailbox the frame is open on, or `undefined` when none is. */
  private mailboxGuid(): string | undefined {
    return this.state.mailbox()?.guid;
  }

  /** The `no_mailbox` refusal as a value, recorded on the harness channel first. */
  private noMailbox(action: string): MailResult {
    this.noteActionHint(action, "no_mailbox", WrathClient.NO_MAILBOX);
    return { ok: false, status: "no_mailbox", hint: WrathClient.NO_MAILBOX };
  }

  /** The mailbox the frame is open on, or a thrown explanation (for the calls that return state, not a verdict). */
  private mailboxGuidOrThrow(what: string): string {
    const guid = this.mailboxGuid();
    if (guid === undefined) throw new Error(`${what}: ${WrathClient.NO_MAILBOX}`);
    const far = this.outOfReach(guid, "mailbox", MAILBOX_RANGE);
    if (far !== undefined) throw new Error(`${what}: ${far.hint} (nothing was sent)`);
    return guid;
  }

  /**
   * The `too_far` refusal, when the cache proves the open mailbox out of
   * reach: the core checks its range on every mail call (`CanOpenMailBox`)
   * and drops one from out of range without a word.
   */
  private mailboxTooFar(action: string, mailbox: string): MailResult | undefined {
    const far = this.outOfReach(mailbox, "mailbox", MAILBOX_RANGE);
    if (far === undefined) return undefined;
    this.noteActionHint(action, "too_far", far.hint);
    return { ok: false, status: "too_far", distance: far.distance, hint: far.hint };
  }

  /** Open a mailbox (`CMSG_GAMEOBJ_USE` on it, as a client does) and wait for the frame (`SMSG_SHOW_MAILBOX`). */
  async openMailbox(mailbox: GuidOrUnit, options: MailOptions = {}): Promise<WithResolved<MailboxState>> {
    return this.byName(mailbox, "openMailbox(mailbox)", async (id) => {
      const far = this.outOfReach(id, "mailbox", MAILBOX_RANGE);
      if (far !== undefined) throw new Error(`openMailbox(${id}): ${far.hint} (nothing was sent)`);
      // The core never answers CMSG_GAMEOBJ_USE on a mailbox with
      // SMSG_SHOW_MAILBOX (GameObject::Use has no mailbox case; the client
      // opens the frame locally). What proves the box is open and in reach
      // is the first list: CMSG_GET_MAIL_LIST is refused silently unless
      // Player::GetGameObjectIfCanInteractWith(guid, MAILBOX) holds, and
      // answered with SMSG_MAIL_LIST_RESULT when it does. The use is still
      // sent, as a client does, so the server sees the same sequence.
      const sinceSeq = this.events.recent(1)[0]?.seq;
      await this.useGameObject(id, false);
      await this.raw("CMSG_GET_MAIL_LIST", [{ guid: id }]);
      const listed = await this.waitEvent(
        (e) => isEvent(e, "SMSG_MAIL_LIST_RESULT") && !isDecodeError(e.data) && (sinceSeq === undefined || e.seq > sinceSeq),
        { timeout: options.timeout ?? 10_000, description: `the SMSG_MAIL_LIST_RESULT answering openMailbox(${id}) (is it a mailbox, and are you within reach?)` },
      );
      this.state.mailboxOpened(id, listed.seq, listed.ts);
      return this.state.mailbox()!;
    });
  }

  private async waitMailResult(call: string, action: number, sinceSeq: number | undefined, timeout: number, what: string): Promise<MailResult> {
    const event = await this.waitEvent(
      (e) => isEvent(e, "SMSG_SEND_MAIL_RESULT") && !isDecodeError(e.data) && (e.data as SendMailResultData).action === action && (sinceSeq === undefined || e.seq > sinceSeq),
      { timeout, description: `the SMSG_SEND_MAIL_RESULT answering ${what}` },
    );
    const d = event.data as SendMailResultData;
    if (d.result === 0) {
      const status = (["sent", "money_taken", "item_taken", "returned", "deleted"] as const)[action] ?? "sent";
      return { ok: true, status, mailId: d.mailId };
    }
    const hint =
      `the server refused ${what}: ${mailResultText(d.result)}` +
      (d.inventoryResult !== undefined ? ` (${inventoryResultText(d.inventoryResult) ?? `inventory result ${d.inventoryResult}`})` : "");
    this.noteActionHint(call, "refused", hint);
    return { ok: false, status: "refused", mailId: d.mailId, result: d.result, inventoryResult: d.inventoryResult, hint };
  }

  /**
   * Send a mail from the open mailbox (`CMSG_SEND_MAIL`): a recipient name,
   * subject, body, optional money / COD and up to 12 carried items by
   * `bag`/`slot`. Postage (30 copper) plus any money comes out of
   * `state.money`. Returns the server's verdict; items to another account
   * take an hour to deliver, money and text are immediate.
   */
  async sendMail(to: string, subject: string, body: string, options: SendMailOptions = {}): Promise<MailResult> {
    const mailbox = this.mailboxGuid();
    if (mailbox === undefined) return this.noMailbox("sendMail");
    const far = this.mailboxTooFar("sendMail", mailbox);
    if (far !== undefined) return far;
    const items = options.items ?? [];
    if (items.length > 12) throw new Error(`sendMail: at most 12 items per mail (got ${items.length})`);
    const carried = this.state.bag().items;
    const fields: RawField[] = [{ guid: mailbox }, { cstring: to.trim() }, { cstring: subject }, { cstring: body }, { u32: 41 }, { u32: 0 }, { u8: items.length }];
    for (const [i, ref] of items.entries()) {
      // Each attachment is a bag/slot pair or a carried item's name, resolved
      // the same way every other item-taking call resolves one.
      const where = typeof ref === "object" ? { bag: ref.bag, slot: ref.slot } : resolveItemSlot(carried, ref, undefined, "sendMail({ items })", "state.bag()");
      if ("refusal" in where) {
        this.noteActionHint("sendMail", "no_item", where.refusal);
        return { ok: false, status: "no_item", hint: where.refusal };
      }
      const row = carried.find((it) => it.bag === where.bag && it.slot === where.slot);
      if (row === undefined) {
        const hint = `nothing is carried at bag ${where.bag} slot ${where.slot} — state.bag().items lists what is, and an attachment can also be given by name`;
        this.noteActionHint("sendMail", "no_item", hint);
        return { ok: false, status: "no_item", hint };
      }
      fields.push({ u8: i }, { guid: row.guid });
    }
    fields.push({ u32: options.money ?? 0 }, { u32: options.cod ?? 0 }, { u64: "0" }, { u8: 0 });
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_SEND_MAIL", fields);
    return this.waitMailResult("sendMail", 0, sinceSeq, options.timeout ?? 10_000, `sendMail(${JSON.stringify(to.trim())})`);
  }

  /** List the inbox at the open mailbox (`CMSG_GET_MAIL_LIST`) and return it (`SMSG_MAIL_LIST_RESULT`, also `state.mailbox()`). */
  async mailList(options: MailOptions = {}): Promise<MailboxState> {
    const mailbox = this.mailboxGuidOrThrow("mailList()");
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_GET_MAIL_LIST", [{ guid: mailbox }]);
    const listed = await this.waitEvent(
      (e) => isEvent(e, "SMSG_MAIL_LIST_RESULT") && !isDecodeError(e.data) && (sinceSeq === undefined || e.seq > sinceSeq),
      { timeout: options.timeout ?? 10_000, description: "the SMSG_MAIL_LIST_RESULT answering mailList()" },
    );
    await this.nameMailSenders(listed.seq, options.timeout ?? 10_000);
    return this.state.mailbox()!;
  }

  /**
   * A player-sent mail carries only the sender's guid, and the module names
   * guids it sees in update blocks, not in mail — the sender is usually
   * logged out. A client asks `CMSG_NAME_QUERY` for each unknown sender as
   * it fills the inbox; so does this, and waits (briefly) for the answers so
   * `mails[].senderName` is joined on return.
   */
  private async nameMailSenders(sinceSeq: number, timeout: number): Promise<void> {
    const unknown = [...new Set((this.state.mailbox()?.mails ?? []).filter((m) => m.senderGuid !== undefined && m.senderName === undefined).map((m) => m.senderGuid!))];
    if (unknown.length === 0) return;
    for (const guid of unknown) await this.raw("CMSG_NAME_QUERY", [{ guid }]);
    await this.waitEvent(
      (e) => e.seq > sinceSeq && (this.state.mailbox()?.mails ?? []).every((m) => m.senderGuid === undefined || m.senderName !== undefined),
      { timeout: Math.min(timeout, 5_000), description: `the SMSG_NAME_QUERY_RESPONSE for the mail sender(s) ${unknown.join(", ")}` },
    ).catch(() => undefined);
  }

  /** Take the money out of a mail (`CMSG_MAIL_TAKE_MONEY`) and return the verdict. */
  async takeMailMoney(mailId: number, options: MailOptions = {}): Promise<MailResult> {
    const mailbox = this.mailboxGuid();
    if (mailbox === undefined) return this.noMailbox("takeMailMoney");
    const far = this.mailboxTooFar("takeMailMoney", mailbox);
    if (far !== undefined) return far;
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_MAIL_TAKE_MONEY", [{ guid: mailbox }, { u32: mailId }]);
    return this.waitMailResult("takeMailMoney", 1, sinceSeq, options.timeout ?? 10_000, `takeMailMoney(${mailId})`);
  }

  /** Take one attached item out of a mail (`CMSG_MAIL_TAKE_ITEM`; `itemGuidLow` from `state.mailbox().mails[].items[]`) and return the verdict. */
  async takeMailItem(mailId: number, itemGuidLow: number, options: MailOptions = {}): Promise<MailResult> {
    const mailbox = this.mailboxGuid();
    if (mailbox === undefined) return this.noMailbox("takeMailItem");
    const far = this.mailboxTooFar("takeMailItem", mailbox);
    if (far !== undefined) return far;
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_MAIL_TAKE_ITEM", [{ guid: mailbox }, { u32: mailId }, { u32: itemGuidLow }]);
    return this.waitMailResult("takeMailItem", 2, sinceSeq, options.timeout ?? 10_000, `takeMailItem(${mailId}, ${itemGuidLow})`);
  }

  /** Delete a mail (`CMSG_MAIL_DELETE`) and return the verdict. */
  async deleteMail(mailId: number, options: MailOptions = {}): Promise<MailResult> {
    const mailbox = this.mailboxGuid();
    if (mailbox === undefined) return this.noMailbox("deleteMail");
    const far = this.mailboxTooFar("deleteMail", mailbox);
    if (far !== undefined) return far;
    const sinceSeq = this.events.recent(1)[0]?.seq;
    // u64 mailbox, u32 mailId, u32 mail template id: HandleMailDelete reads
    // all three, and a body without the third is a ByteBufferException the
    // core skips silently (seen live on the first mail smoke).
    await this.raw("CMSG_MAIL_DELETE", [{ guid: mailbox }, { u32: mailId }, { u32: 0 }]);
    return this.waitMailResult("deleteMail", 4, sinceSeq, options.timeout ?? 10_000, `deleteMail(${mailId})`);
  }

  // -------------------------------------------------------------- auction

  private static readonly NO_AUCTIONEER =
    'no auction house is open — walk to an auctioneer (state.units({ role: "auctioneer" })) and call openAuctionHouse(guid) first';

  /**
   * Auction lists run one at a time, and so do posts, bids and cancels: a
   * list's reply does not say which search it answers, nor a refusal which
   * bid. Lists are also spaced by the wait the server asks for.
   */
  private readonly auctionTurns: Record<"list" | "command", Promise<unknown>> = { list: Promise.resolve(), command: Promise.resolve() };
  private auctionListAt = 0;

  private inAuctionTurn<T>(kind: "list" | "command", run: () => Promise<T>): Promise<T> {
    const turn = this.auctionTurns[kind].then(run);
    this.auctionTurns[kind] = turn.catch(() => undefined);
    return turn;
  }

  /** The server's silence as an answer, recorded on the harness channel first; any other failure is thrown on. */
  private auctionSilence(call: string, e: unknown, means: string): { ok: false; status: "no_answer"; hint: string } {
    if (!(e instanceof EventTimeoutError)) throw e;
    const hint = `the server did not answer ${call}, which is how it refuses one: ${means}`;
    this.noteActionHint(call.split("(")[0]!, "no_answer", hint);
    return { ok: false, status: "no_answer", hint };
  }

  /** The auctioneer the house is open at, or the refusal, recorded on the harness channel first. */
  private auctioneer(call: string): { guid: string } | { refusal: AuctionNotAtHouse } {
    const guid = this.state.auctionHouse()?.guid;
    if (guid === undefined) {
      this.noteActionHint(call, "no_auctioneer", WrathClient.NO_AUCTIONEER);
      return { refusal: { ok: false, status: "no_auctioneer", hint: WrathClient.NO_AUCTIONEER } };
    }
    const far = this.outOfReach(guid, "auctioneer");
    if (far === undefined) return { guid };
    this.noteActionHint(call, "too_far", far.hint);
    return { refusal: { ok: false, status: "too_far", distance: far.distance, hint: far.hint } };
  }

  /** Open the auction house at an auctioneer (`MSG_AUCTION_HELLO`, answered with the same opcode; also `state.auctionHouse()`). */
  async openAuctionHouse(npcGuid: GuidOrUnit, options: AuctionOptions = {}): Promise<WithResolved<AuctionHouseState>> {
    return this.byName(npcGuid, "openAuctionHouse(npcGuid)", async (id) => {
      const far = this.outOfReach(id, "auctioneer");
      if (far !== undefined) throw new Error(`openAuctionHouse(${id}): ${far.hint} (nothing was sent)`);
      const sinceSeq = this.events.recent(1)[0]?.seq;
      await this.raw("MSG_AUCTION_HELLO", [{ guid: id }]);
      await this.waitEvent(
        (e) => isEvent(e, "MSG_AUCTION_HELLO") && !isDecodeError(e.data) && guidKey((e.data as AuctionHelloData).guid) === id && (sinceSeq === undefined || e.seq > sinceSeq),
        { timeout: options.timeout ?? 10_000, description: `the MSG_AUCTION_HELLO for ${id} (is it an auctioneer — state.units({ role: "auctioneer" }) — within ~${INTERACT_RANGE}y, and are you alive?)` },
      );
      return this.state.auctionHouse()!;
    });
  }

  /** Send one list request in turn and answer its rows, each auction once, with item and seller names joined. */
  private auctionList(call: string, opcode: string, fields: (auctioneer: string) => RawField[], reply: string, timeout: number): Promise<{ auctions: AuctionRow[]; data: AuctionListData } | Extract<AuctionListResult, { ok: false }>> {
    return this.inAuctionTurn("list", async () => {
      const wait = this.auctionListAt - Date.now();
      if (wait > 0) await this.sleepAborting(wait, "the auction house's wait between searches");
      const at = this.auctioneer(call);
      if ("refusal" in at) return at.refusal;
      const sinceSeq = this.events.recent(1)[0]?.seq;
      await this.raw(opcode, fields(at.guid));
      let listed: StreamEvent;
      try {
        listed = await this.waitEvent((e) => e.opcode === reply && !isDecodeError(e.data) && (sinceSeq === undefined || e.seq > sinceSeq), { timeout, description: `the ${reply} answering ${call}` });
      } catch (e) {
        return this.auctionSilence(call, e, `the auctioneer is not within ~${INTERACT_RANGE}y, or you are dead`);
      }
      const data = listed.data as AuctionListData;
      this.auctionListAt = Date.now() + data.searchDelayMs;
      await this.nameAuctions(data, listed.seq, timeout);
      const rows = new Map(data.auctions.map((d) => [d.auctionId, d] as const));
      return { auctions: [...rows.values()].map((d) => this.state.auctionRowOf(d)), data };
    });
  }

  /** Ask for the sellers' names a client asks for as it draws a list, and wait briefly for those and the items'. */
  private async nameAuctions(data: AuctionListData, sinceSeq: number, timeout: number): Promise<void> {
    const sellers = [...new Set(data.auctions.map((d) => d.ownerGuid))].filter((g) => this.state.nameOf(g) === undefined);
    for (const guid of sellers) await this.raw("CMSG_NAME_QUERY", [{ guid }]);
    const named = (): boolean => sellers.every((g) => this.state.nameOf(g) !== undefined) && data.auctions.every((d) => this.state.items.has(d.itemId));
    if (named()) return;
    await this.waitEvent((e) => e.seq > sinceSeq && named(), { timeout: Math.min(timeout, 3_000), description: "the item and seller names of the auctions listed" }).catch(() => undefined);
  }

  /**
   * Search the open auction house (`CMSG_AUCTION_LIST_ITEMS`), a page of at
   * most 50 rows at a time. Nothing is asked for beyond the page.
   */
  async searchAuctions(options: AuctionSearchOptions = {}): Promise<AuctionListResult> {
    const sort = options.sort === undefined ? "buyout" : canonicalWord(AUCTION_SORT_WORDS, options.sort);
    if (sort === undefined) throw new TypeError(`searchAuctions: sort ${JSON.stringify(options.sort)} is not one of ${AUCTION_SORTS.join(", ")}`);
    if (options.maxLevel !== undefined && !options.minLevel) throw new TypeError("searchAuctions: the server reads maxLevel only beside a minLevel of 1 or more — pass both");
    const offset = options.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0) throw new TypeError(`searchAuctions: offset ${offset} is not a row number — pass 0, or the last answer's nextOffset`);
    const descending = options.descending === true;
    const { column, ascendingFlag } = AUCTION_SORT_COLUMNS[sort];
    const any = 0xffffffff;
    const got = await this.auctionList(
      "searchAuctions",
      "CMSG_AUCTION_LIST_ITEMS",
      (guid) => [
        { guid },
        { u32: offset },
        { cstring: (options.name ?? "").trim() },
        { u8: options.minLevel ?? 0 },
        { u8: options.maxLevel ?? 0 },
        { u32: options.inventoryType ?? any },
        { u32: options.class ?? any },
        { u32: options.subClass ?? any },
        { u32: options.quality ?? any },
        { u8: options.usable === true ? 1 : 0 },
        { u8: 0 },
        { u8: 1 },
        { u8: column },
        { u8: descending ? 1 - ascendingFlag : ascendingFlag },
      ],
      "SMSG_AUCTION_LIST_RESULT",
      options.timeout ?? 10_000,
    );
    if ("ok" in got) return got;
    // The server sorts only what does not fit one page; the client sorts the rest itself.
    if (got.data.total <= AUCTION_PAGE_ROWS) got.auctions.sort((a, b) => (descending ? -1 : 1) * compareAuctions(sort, a, b));
    const next = offset + got.data.count;
    return { ok: true, status: "listed", auctions: got.auctions, total: got.data.total, nextOffset: got.data.count > 0 && next < got.data.total ? next : undefined };
  }

  /** This character's own auctions in this house (`CMSG_AUCTION_LIST_OWNER_ITEMS`). */
  async myAuctions(options: AuctionOptions = {}): Promise<AuctionListResult> {
    const got = await this.auctionList("myAuctions", "CMSG_AUCTION_LIST_OWNER_ITEMS", (guid) => [{ guid }, { u32: 0 }], "SMSG_AUCTION_OWNER_LIST_RESULT", options.timeout ?? 10_000);
    if ("ok" in got) return got;
    return { ok: true, status: "listed", auctions: got.auctions, total: got.data.total, nextOffset: undefined };
  }

  /**
   * The auctions this character is winning, and those it was outbid on this
   * session that still run (`CMSG_AUCTION_LIST_BIDDER_ITEMS`; the client
   * names the outbid ones, the server does not remember them).
   */
  async myBids(options: AuctionOptions = {}): Promise<AuctionListResult> {
    const outbid = [...new Set((this.state.auctionHouse()?.notices ?? []).filter((n) => n.kind === "outbid").map((n) => n.auctionId))];
    const got = await this.auctionList(
      "myBids",
      "CMSG_AUCTION_LIST_BIDDER_ITEMS",
      (guid) => [{ guid }, { u32: 0 }, { u32: outbid.length }, ...outbid.map((id) => ({ u32: id }))],
      "SMSG_AUCTION_BIDDER_LIST_RESULT",
      options.timeout ?? 10_000,
    );
    if ("ok" in got) return got;
    return { ok: true, status: "listed", auctions: got.auctions, total: got.data.truncated ? got.data.total : got.auctions.length, nextOffset: undefined };
  }

  /** A post, bid or cancel the SDK did not send, recorded on the harness channel first. */
  private auctionDeclined(call: string, status: "no_item" | "bid_too_low" | "not_enough_money" | "not_listed" | "no_buyout", hint: string): AuctionRefusal {
    this.noteActionHint(call, status, hint);
    return { ok: false, status, hint };
  }

  /** Send a post, bid or cancel in turn and read its verdict; `silence` says what the server's silence can mean, `auctionId` what an ok has to name. */
  private auctionCommand(call: string, opcode: string, fields: RawField[], action: number, auctionId: number | undefined, timeout: number, silence: string, refused: (error: number) => string): Promise<{ auctionId: number } | AuctionRefusal> {
    return this.inAuctionTurn("command", async () => {
      const sinceSeq = this.events.recent(1)[0]?.seq;
      await this.raw(opcode, fields);
      let event: StreamEvent;
      try {
        event = await this.waitEvent(
          (e) => {
            if (!isEvent(e, "SMSG_AUCTION_COMMAND_RESULT") || isDecodeError(e.data) || (sinceSeq !== undefined && e.seq <= sinceSeq)) return false;
            const d = e.data as AuctionCommandResultData;
            return d.action === action && (d.error !== 0 || auctionId === undefined || d.auctionId === auctionId);
          },
          { timeout, description: `the SMSG_AUCTION_COMMAND_RESULT answering ${call}` },
        );
      } catch (e) {
        return this.auctionSilence(call, e, silence);
      }
      const d = event.data as AuctionCommandResultData;
      if (d.error === 0) return { auctionId: d.auctionId };
      const hint = `the server refused ${call}: ${refused(d.error)}`;
      this.noteActionHint(call.split("(")[0]!, "refused", hint);
      return { ok: false, status: "refused", error: d.error, hint };
    });
  }

  /**
   * Post a carried item or stack (`CMSG_AUCTION_SELL_ITEM`): a bag/slot pair
   * or a name, the starting bid and buyout for the whole stack in copper, and
   * 12, 24 or 48 hours. The deposit is taken now.
   */
  async postAuction(item: { bag: number; slot: number } | string, options: PostAuctionOptions): Promise<PostAuctionResult> {
    const hours = options?.hours ?? 24;
    const { bid, buyout = 0 } = options ?? {};
    if (!(isCopper(bid) && bid > 0)) throw new TypeError(`postAuction: bid ${bid} is not a price — pass { bid } as whole copper for the stack, 1 or more`);
    if (!isCopper(buyout) || (buyout > 0 && buyout < bid)) throw new TypeError(`postAuction: buyout ${buyout} is not a price at or above the bid of ${bid} — whole copper for the stack, or leave it out`);
    if (hours !== 12 && hours !== 24 && hours !== 48) throw new TypeError(`postAuction: hours ${hours} — an auction runs 12, 24 or 48 hours`);
    const at = this.auctioneer("postAuction");
    if ("refusal" in at) return at.refusal;
    const carried = this.state.bag().items;
    const where = typeof item === "string" ? resolveItemSlot(carried, item, undefined, "postAuction(item, options)", "state.bag()") : { bag: item.bag, slot: item.slot };
    if ("refusal" in where) return this.auctionDeclined("postAuction", "no_item", where.refusal);
    const row = carried.find((i) => i.bag === where.bag && i.slot === where.slot);
    if (row === undefined) return this.auctionDeclined("postAuction", "no_item", `nothing is carried at bag ${where.bag} slot ${where.slot} — state.bag().items lists what is, and an item can also be given by name`);
    const held = row.count ?? 1;
    const count = options.count ?? held;
    if (!Number.isInteger(count) || count < 1 || count > held) return this.auctionDeclined("postAuction", "no_item", `count ${count} is not 1 to ${held}, what the stack at bag ${row.bag} slot ${row.slot} holds`);
    const sellPrice = row.itemId === undefined ? undefined : this.state.items.get(row.itemId)?.value.sellPrice;
    const percent = this.state.auctionHouse()?.depositPercent;
    const deposit = sellPrice === undefined || percent === undefined ? undefined : auctionDeposit(sellPrice, count, hours, percent);
    const label = `postAuction(${JSON.stringify(row.name ?? `item ${row.itemId}`)})`;
    const got = await this.auctionCommand(
      label,
      "CMSG_AUCTION_SELL_ITEM",
      [{ guid: at.guid }, { u32: 1 }, { guid: row.guid }, { u32: count }, { u32: bid }, { u32: buyout }, { u32: hours * 60 }],
      0,
      undefined,
      options.timeout ?? 5_000,
      `the auctioneer is not within ~${INTERACT_RANGE}y, or you are dead`,
      (error) =>
        error === 2
          ? "this item cannot be auctioned (soulbound, a quest item, conjured, one that expires, or a bag that is not empty)"
          : error === 3
            ? `not enough money for the deposit${deposit === undefined ? "" : ` of ${deposit} copper`}`
            : auctionErrorText(error),
    );
    return "ok" in got ? got : { ok: true, status: "posted", auctionId: got.auctionId, deposit };
  }

  /** Bid on an auction (`CMSG_AUCTION_PLACE_BID`): total copper, taken now and mailed back when someone bids more. At or above the buyout it buys. */
  async bidAuction(auctionId: number, copper: number, options: AuctionOptions = {}): Promise<BidAuctionResult> {
    if (!(isCopper(copper) && copper > 0)) throw new TypeError(`bidAuction: ${copper} is not a price — pass whole copper, 1 or more`);
    return this.placeBid("bidAuction", auctionId, copper, options);
  }

  /** Buy an auction at its buyout price, as last listed (`CMSG_AUCTION_PLACE_BID` at that price). */
  async buyoutAuction(auctionId: number, options: AuctionOptions = {}): Promise<BidAuctionResult> {
    const row = this.state.auctionListed(auctionId);
    if (row === undefined) return this.auctionDeclined("buyoutAuction", "not_listed", `auction ${auctionId} is not one you have listed, so its price is not known — searchAuctions() lists auctions with their auctionId`);
    if (row.buyout === undefined) return this.auctionDeclined("buyoutAuction", "no_buyout", `the seller of auction ${auctionId} set no buyout — bidAuction(${auctionId}, ${row.minBid}) is the least bid`);
    return this.placeBid("buyoutAuction", auctionId, row.buyout, options);
  }

  /** The bid both calls send, after the checks a client makes: the server drops a bid that fails one without a word. */
  private async placeBid(call: string, auctionId: number, copper: number, options: AuctionOptions): Promise<BidAuctionResult> {
    const at = this.auctioneer(call);
    if ("refusal" in at) return at.refusal;
    const row = this.state.auctionListed(auctionId);
    const buys = row?.buyout !== undefined && copper >= row.buyout;
    if (row !== undefined && !row.mine && !buys && copper < row.minBid) return this.auctionDeclined(call, "bid_too_low", `${copper} copper is under the least bid on auction ${auctionId}, ${row.minBid}`);
    const money = this.state.money?.value;
    if (row?.mine !== true && money !== undefined && money < copper) return this.auctionDeclined(call, "not_enough_money", `you have ${money} copper and this needs ${copper}`);
    const got = await this.auctionCommand(
      `${call}(${auctionId})`,
      "CMSG_AUCTION_PLACE_BID",
      [{ guid: at.guid }, { u32: auctionId }, { u32: copper }],
      2,
      auctionId,
      options.timeout ?? 5_000,
      `someone has bid more since you listed it, you cannot pay the bid, the auctioneer is not within ~${INTERACT_RANGE}y, or you are dead`,
      (error) => (error === 4 ? "that auction is not in this house: sold, ended or cancelled" : auctionErrorText(error)),
    );
    return "ok" in got ? got : { ok: true, status: buys ? "bought" : "bid", auctionId: got.auctionId };
  }

  /** Cancel an own auction (`CMSG_AUCTION_REMOVE_ITEM`): the item comes back by mail, the deposit does not, and one with a bid on it costs the house's cut of that bid. */
  async cancelAuction(auctionId: number, options: AuctionOptions = {}): Promise<CancelAuctionResult> {
    const at = this.auctioneer("cancelAuction");
    if ("refusal" in at) return at.refusal;
    const got = await this.auctionCommand(
      `cancelAuction(${auctionId})`,
      "CMSG_AUCTION_REMOVE_ITEM",
      [{ guid: at.guid }, { u32: auctionId }],
      1,
      auctionId,
      options.timeout ?? 5_000,
      `the auction has a bid and you cannot pay the house's cut of it, the auctioneer is not within ~${INTERACT_RANGE}y, or you are dead`,
      (error) => (error === 2 ? "it is not an auction of yours in this house (sold, ended, cancelled, or another player's)" : auctionErrorText(error)),
    );
    return "ok" in got ? got : { ok: true, status: "cancelled", auctionId: got.auctionId };
  }

  // ---------------------------------------------------------------- arena

  private arenaDeclined(call: string, status: ArenaDeclined["status"], hint: string): ArenaDeclined {
    this.noteActionHint(call, status, hint);
    return { ok: false, status, hint };
  }

  /** Send one arena request and wait for the event that answers it; the server's silence is `no_answer`, recorded on the harness channel first. */
  private async arenaAsk(call: string, opcode: string, fields: RawField[], answered: (e: StreamEvent) => boolean, timeout: number, silence: string): Promise<StreamEvent | { ok: false; status: "no_answer"; hint: string }> {
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw(opcode, fields);
    try {
      return await this.waitEvent((e) => !isDecodeError(e.data) && (sinceSeq === undefined || e.seq > sinceSeq) && answered(e), { timeout, description: `the server's answer to ${call}` });
    } catch (e) {
      if (!(e instanceof EventTimeoutError)) throw e;
      const hint = `the server did not answer ${call}: ${silence}`;
      this.noteActionHint(call, "no_answer", hint);
      return { ok: false, status: "no_answer", hint };
    }
  }

  /** `CMSG_BATTLEFIELD_PORT`: the queue's own bytes from its status packet, then enter (1) or leave (0). */
  private arenaPort(slot: BattlefieldStatusData, action: 0 | 1): RawField[] {
    return [{ u8: slot.arenaType ?? 0 }, { u8: ARENA_TYPE_MARK }, { u32: slot.bgTypeId ?? 0 }, { u16: ARENA_STATUS_TAIL }, { u8: action }];
  }

  /**
   * Queue for an arena skirmish at a battlemaster
   * (`CMSG_BATTLEMASTER_JOIN_ARENA`), alone or as the party you lead. The
   * invitation comes later, on `state.arena()`.
   */
  async joinArena(battlemasterGuid: GuidOrUnit, options: JoinArenaOptions): Promise<WithResolved<JoinArenaResult>> {
    const size = options?.size;
    if (size !== 2 && size !== 3 && size !== 5) throw new TypeError(`joinArena: size ${size} — pass { size } as 2, 3 or 5, the players a side`);
    const group = options.group === true;
    return this.byName(battlemasterGuid, "joinArena(battlemasterGuid)", async (id): Promise<JoinArenaResult> => {
      const far = this.outOfReach(id, "battlemaster");
      if (far !== undefined) {
        this.noteActionHint("joinArena", "too_far", far.hint);
        return { ok: false, status: "too_far", distance: far.distance, hint: far.hint };
      }
      const phase = this.state.arena()?.phase;
      if (phase === "preparing" || phase === "in_progress" || phase === "ended") return this.arenaDeclined("joinArena", "in_match", "you are still in a match; leaveArena() leaves it. Nothing was sent.");
      if (group && this.state.group()?.leader !== true) return this.arenaDeclined("joinArena", "not_leader", "only the leader of a party can queue it (state.group().leader); without group you queue alone. Nothing was sent.");
      const got = await this.arenaAsk(
        "joinArena",
        "CMSG_BATTLEMASTER_JOIN_ARENA",
        [{ guid: id }, { u8: size === 2 ? 0 : size === 3 ? 1 : 2 }, { u8: group ? 1 : 0 }, { u8: 0 }],
        (e) => (isEvent(e, "SMSG_BATTLEFIELD_STATUS") && (e.data as BattlefieldStatusData).status !== 0) || (isEvent(e, "SMSG_GROUP_JOINED_BATTLEGROUND") && (e.data as GroupJoinedBattlegroundData).result <= 0),
        options.timeout ?? 5_000,
        'which is how it refuses one: this is not a battlemaster (state.units({ role: "battlemaster" })), or your level is under the arena\'s',
      );
      if ("ok" in got) return got;
      if (isEvent(got, "SMSG_BATTLEFIELD_STATUS")) return { ok: true, status: "queued", arena: this.state.arena()! };
      const { result } = got.data as GroupJoinedBattlegroundData;
      const hint = `the server refused joinArena: ${arenaJoinText(result)}`;
      this.noteActionHint("joinArena", "refused", hint);
      return { ok: false, status: "refused", result, hint };
    });
  }

  /** Enter the match you were invited to (`CMSG_BATTLEFIELD_PORT`), and wait until you are inside. */
  async acceptArena(options: ArenaOptions = {}): Promise<AcceptArenaResult> {
    const slot = this.state.arenaSlotData();
    if (slot?.status !== 2) return this.arenaDeclined("acceptArena", "not_invited", `you have no arena invitation (state.arena().phase is "${this.state.arena()?.phase ?? "none"}"). Nothing was sent.`);
    if (this.state.self.inCombat?.value === true) return this.arenaDeclined("acceptArena", "in_combat", "you cannot enter an arena in combat; the invitation stands until state.arena().inviteSecondsLeft runs out. Nothing was sent.");
    const got = await this.arenaAsk("acceptArena", "CMSG_BATTLEFIELD_PORT", this.arenaPort(slot, 1), (e) => isEvent(e, "SMSG_NEW_WORLD"), options.timeout ?? 30_000, "the invitation may have lapsed; read state.arena()");
    return "ok" in got ? got : { ok: true, status: "entered", arena: this.state.arena()! };
  }

  /**
   * Leave whatever arena you are in: the queue, an invitation (which declines
   * it), both for the whole party that queued together
   * (`CMSG_BATTLEFIELD_PORT`), or the match (`CMSG_LEAVE_BATTLEFIELD`), and
   * wait until you are out.
   */
  async leaveArena(options: ArenaOptions = {}): Promise<LeaveArenaResult> {
    const slot = this.state.arenaSlotData();
    if (slot === undefined || slot.status === 0) return this.arenaDeclined("leaveArena", "not_in_arena", "you are in no arena queue or match. Nothing was sent.");
    const inMatch = slot.status === 3;
    const over = (slot.closesInMs ?? 0) > 0;
    if (!over && this.state.self.inCombat?.value === true) return this.arenaDeclined("leaveArena", "in_combat", `you cannot leave ${inMatch ? "a match" : "the queue"} in combat. Nothing was sent.`);
    const got = inMatch
      ? await this.arenaAsk("leaveArena", "CMSG_LEAVE_BATTLEFIELD", this.arenaPort(slot, 0).slice(0, 4), (e) => isEvent(e, "SMSG_NEW_WORLD"), options.timeout ?? 30_000, "you are still in the match; read state.arena()")
      : await this.arenaAsk("leaveArena", "CMSG_BATTLEFIELD_PORT", this.arenaPort(slot, 0), (e) => isEvent(e, "SMSG_BATTLEFIELD_STATUS") && (e.data as BattlefieldStatusData).status === 0, options.timeout ?? 5_000, "you may still be queued; read state.arena()");
    return "ok" in got ? got : { ok: true, status: inMatch ? "left_match" : "left_queue" };
  }

  // ----------------------------------------------------------------- bank

  /** Open the bank at a banker (`CMSG_BANKER_ACTIVATE`) and return it once the frame opens (`SMSG_SHOW_BANK`; also `state.bank()`). */
  async openBank(npcGuid: GuidOrUnit, options: BankOptions = {}): Promise<WithResolved<BankContents>> {
    return this.byName(npcGuid, "openBank(npcGuid)", async (id) => {
      const far = this.outOfReach(id, "banker");
      if (far !== undefined) throw new Error(`openBank(${id}): ${far.hint} (nothing was sent)`);
      const sinceSeq = this.events.recent(1)[0]?.seq;
      await this.raw("CMSG_BANKER_ACTIVATE", [{ guid: id }]);
      await this.waitEvent(
        (e) => isEvent(e, "SMSG_SHOW_BANK") && !isDecodeError(e.data) && guidKey((e.data as ShowFrameData).guid) === id && (sinceSeq === undefined || e.seq > sinceSeq),
        { timeout: options.timeout ?? 10_000, description: `the SMSG_SHOW_BANK for ${id} (is it a banker — state.units({ role: "banker" }) — within reach?)` },
      );
      return this.state.bank();
    });
  }

  /**
   * The `no_bank` refusal, when the bank frame was never opened. The server
   * answers `CMSG_AUTOBANK_ITEM` with silence in that case, so without this
   * check the call would spend its whole timeout learning nothing.
   */
  private bankClosed(call: string): BankMoveResult | undefined {
    if (this.state.bank().guid !== undefined) return undefined;
    const hint = 'no bank open — walk to a banker (state.units({ role: "banker" })) and call openBank(guid) first';
    this.noteActionHint(call, "no_bank", hint);
    return { ok: false, status: "no_bank", hint };
  }

  /**
   * The `too_far` refusal, when the cache proves the banker the frame was
   * opened at out of reach: the core checks the banker's range on every bank
   * move (`CanUseBank`) and drops one from out of range without a word.
   */
  private bankerTooFar(call: string): BankMoveResult | undefined {
    const banker = this.state.bank().guid;
    const far = banker === undefined ? undefined : this.outOfReach(banker, "banker");
    if (far === undefined) return undefined;
    this.noteActionHint(call, "too_far", far.hint);
    return { ok: false, status: "too_far", distance: far.distance, hint: far.hint };
  }

  /** The `no_item` refusal, recorded on the harness channel first. */
  private noBankItem(call: string, hint: string): BankMoveResult {
    this.noteActionHint(call, "no_item", hint);
    return { ok: false, status: "no_item", hint };
  }

  /**
   * One bank move: send the opcode, then wait for the item's guid to show up
   * where `landed` says, or for the server's `SMSG_INVENTORY_CHANGE_FAILURE`.
   */
  private async bankMove(
    call: string,
    opcode: "CMSG_AUTOBANK_ITEM" | "CMSG_AUTOSTORE_BANK_ITEM",
    guid: string,
    bag: number,
    slot: number,
    landed: () => { bag: number; slot: number } | undefined,
    timeout: number,
    what: string,
  ): Promise<BankMoveResult> {
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw(opcode, [{ u8: bag }, { u8: slot }]);
    let failure: InventoryChangeFailureData | undefined;
    let place: { bag: number; slot: number } | undefined;
    await this.waitEvent(
      (e) => {
        if (sinceSeq !== undefined && e.seq <= sinceSeq) return false;
        if (isEvent(e, "SMSG_INVENTORY_CHANGE_FAILURE") && !isDecodeError(e.data)) {
          const d = e.data as InventoryChangeFailureData;
          // Not every refusal on the stream is this move's: one that names
          // another item falls through to the arrival check below.
          if (isOwnInventoryFailure(d, guid)) {
            failure = d;
            return true;
          }
        }
        place = landed();
        return place !== undefined;
      },
      { timeout, includeBuffered: false, description: `the item to move (or SMSG_INVENTORY_CHANGE_FAILURE) after ${what}` },
    );
    if (failure !== undefined) {
      const f: InventoryChangeFailureData = failure;
      const hint = `the server refused ${what}: ${inventoryResultText(f.result) ?? `inventory result ${f.result}`}`;
      this.noteActionHint(call, "refused", hint);
      return { ok: false, status: "refused", guid, result: f.result, hint };
    }
    const at = place ?? landed()!;
    return { ok: true, status: "moved", guid, bag: at.bag, slot: at.slot };
  }

  /**
   * Put a carried item in the bank (`CMSG_AUTOBANK_ITEM`; `bag`/`slot` as
   * `state.bag()` lists them) and return where it landed in `state.bank()`,
   * or the server's refusal (bank full, not at a banker, ...). Needs the
   * bank frame open (`openBank`).
   */
  async bankDeposit(bagOrName: number | string, slot?: number | BankOptions, options: BankOptions = {}): Promise<WithResolved<BankMoveResult>> {
    if (slot !== null && typeof slot === "object") {
      options = slot;
      slot = undefined;
    }
    const closed = this.bankClosed("bankDeposit") ?? this.bankerTooFar("bankDeposit");
    if (closed !== undefined) return closed;
    const where = resolveItemSlot(this.state.bag().items, bagOrName, slot, "bankDeposit(bagOrName, slot?)", "state.bag()");
    if ("refusal" in where) return this.noBankItem("bankDeposit", where.refusal);
    const { bag, slot: at } = where;
    const row = this.state.bag().items.find((it) => it.bag === bag && it.slot === at);
    if (row === undefined) {
      return this.noBankItem("bankDeposit", `nothing is carried at bag ${bag} slot ${at} — state.bag().items lists what is, and the item's name works in place of the bag`);
    }
    const guid = row.guid;
    return withResolved(where, await this.bankMove(
      "bankDeposit",
      "CMSG_AUTOBANK_ITEM",
      guid,
      bag,
      at,
      () => {
        const hit = this.state.bank().items.find((it) => it.guid === guid);
        return hit === undefined ? undefined : { bag: hit.bag, slot: hit.slot };
      },
      options.timeout ?? 10_000,
      `bankDeposit(${bag}, ${slot})`,
    ));
  }

  /**
   * Take an item out of the bank (`CMSG_AUTOSTORE_BANK_ITEM`; `bag`/`slot`
   * as `state.bank()` lists them: 255 with 39-66 for the main bank, a bank
   * bag's slot 67-73 with its inner slot) and return where it landed in
   * `state.bag()`, or the server's refusal. Needs the bank frame open.
   */
  async bankWithdraw(bagOrName: number | string, slot?: number | BankOptions, options: BankOptions = {}): Promise<WithResolved<BankMoveResult>> {
    if (slot !== null && typeof slot === "object") {
      options = slot;
      slot = undefined;
    }
    const closed = this.bankClosed("bankWithdraw") ?? this.bankerTooFar("bankWithdraw");
    if (closed !== undefined) return closed;
    const where = resolveItemSlot(this.state.bank().items, bagOrName, slot, "bankWithdraw(bagOrName, slot?)", "state.bank()");
    if ("refusal" in where) return this.noBankItem("bankWithdraw", where.refusal);
    const { bag, slot: at } = where;
    const row = this.state.bank().items.find((it) => it.bag === bag && it.slot === at);
    if (row === undefined) {
      return this.noBankItem("bankWithdraw", `nothing is banked at bag ${bag} slot ${at} — state.bank().items lists what is, and the item's name works in place of the bag`);
    }
    const guid = row.guid;
    return withResolved(where, await this.bankMove(
      "bankWithdraw",
      "CMSG_AUTOSTORE_BANK_ITEM",
      guid,
      bag,
      at,
      () => {
        const hit = this.state.bag().items.find((it) => it.guid === guid);
        return hit === undefined ? undefined : { bag: hit.bag, slot: hit.slot };
      },
      options.timeout ?? 10_000,
      `bankWithdraw(${bag}, ${slot})`,
    ));
  }

  /**
   * `CMSG_LEARN_TALENT` — spend one talent point. `rank` is 0-based as on the
   * wire (0 = the first point in that talent). Prefer `learnTalent`, which
   * waits for the `SMSG_TALENTS_INFO` answer.
   */
  learnTalentAsync(talentId: number, rank: number): Promise<ActionResponse> {
    return this.action({ action: "learn_talent", talentId, rank });
  }

  // ------------------------------------------- group loot rolls

  /**
   * Vote on an open roll frame (`CMSG_LOOT_ROLL`): the need / greed / pass /
   * disenchant button for one item on a group-looted corpse. `which` is the
   * item's name as `state.pendingRolls()` lists it (exact, else a unique
   * substring), its item id, or the roll guid. Refusals are values with a
   * hint: nothing pending or nothing by that name (`no_pending_roll`), two
   * frames match (`ambiguous_roll`), a button the server did not offer
   * (`roll_not_allowed`). `rolled` is the server's echo of the counted vote.
   */
  async lootRoll(which: string | number, choice: RollChoice, options: LootRollOptions = {}): Promise<WithResolved<LootRollResult>> {
    const timeout = options.timeout ?? 10_000;
    const voted = canonicalWord(ROLL_CHOICE_WORDS, choice);
    if (voted === undefined) {
      throw new TypeError(`lootRoll(which, choice): choice must be "need", "greed", "pass" or "disenchant", not ${JSON.stringify(choice)}`);
    }
    const vote = ROLL_VOTE[voted];
    const pending = this.state.pendingRolls();
    const show = (rows: readonly PendingRoll[]) =>
      rows.map((r) => `${JSON.stringify(r.name ?? `item ${r.itemId}`)} (${r.allowed.join("/")}, roll ${r.rollGuid})`).join(", ");
    if (pending.length === 0) {
      return this.lootRollRefusal("no_pending_roll",
        "no roll frame is open — a roll only appears (state.pendingRolls()) when a group-looted corpse holds an item at or " +
        "above the group's loot threshold, and it closes after its countdown or once you have voted");
    }
    let roll: PendingRoll | undefined;
    let resolved: ResolvedRef | undefined;
    if (typeof which === "number") {
      const hits = pending.filter((r) => r.itemId === which);
      if (hits.length > 1) return this.lootRollRefusal("ambiguous_roll", `item ${which} is up for ${hits.length} rolls [${show(hits)}] — pass the roll guid`);
      roll = hits[0];
    } else {
      roll = pending.find((r) => r.rollGuid === which);
      if (roll === undefined) {
        const hit = resolveName(which, pending, (r) => r.name);
        if (hit.kind === "many") {
          return this.lootRollRefusal("ambiguous_roll", `${JSON.stringify(which)} matches ${hit.candidates.length} open rolls [${show(hit.candidates)}] — pass the roll guid`);
        }
        if (hit.kind === "one") {
          roll = hit.value;
          if (isFuzzy(hit.tier)) resolved = { input: which, name: hit.name };
        }
      }
    }
    if (roll === undefined) {
      return this.lootRollRefusal("no_pending_roll", `no open roll is for ${JSON.stringify(which)} — the open rolls are [${show(pending)}] (state.pendingRolls())`);
    }
    if (!roll.allowed.includes(voted)) {
      return this.lootRollRefusal("roll_not_allowed",
        `the server offered only ${roll.allowed.join(" / ")} on ${JSON.stringify(roll.name ?? `item ${roll.itemId}`)} — need is withheld when your class ` +
        `cannot use the item, disenchant when nobody in the group can`);
    }
    const chosen = roll;
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_LOOT_ROLL", [{ guid: chosen.rollGuid }, { u32: chosen.slot }, { u8: vote }]);
    const echo = await this.waitEvent(
      (e) =>
        isEvent(e, "SMSG_LOOT_ROLL") &&
        !isDecodeError(e.data) &&
        (sinceSeq === undefined || e.seq > sinceSeq) &&
        // The echo's source guid is ObjectGuid::Empty ("0") from the core (Group::CountRollVote); slot + item name the roll.
        ((e.data as LootRollData).rollGuid === chosen.rollGuid ||
          ((e.data as LootRollData).rollGuid === "0" && (e.data as LootRollData).slot === chosen.slot && (e.data as LootRollData).itemId === chosen.itemId)) &&
        (e.data as LootRollData).playerGuid === this.state.self.guid,
      { timeout, description: `the server counting the ${voted} vote (SMSG_LOOT_ROLL)` },
    );
    const d = echo.data as LootRollData;
    const out: LootRollResult = {
      ok: true,
      status: "rolled",
      rollGuid: chosen.rollGuid,
      // The acknowledgement cannot be read back for the button: a need ack
      // carries rollType 0, which is ROLL_PASS. Report what was pressed.
      choice: voted,
      // 0 (the need ack) and 128 (every other ack, and a pass) are not rolls.
      roll: d.roll >= 1 && d.roll <= 100 ? d.roll : undefined,
      item: { itemId: chosen.itemId, name: chosen.name },
    };
    return resolved === undefined ? out : { ...out, resolved };
  }

  private lootRollRefusal(status: LootRollRefusalStatus, hint: string): LootRollResult {
    this.noteActionHint("lootRoll", status, hint);
    return { ok: false, status, hint };
  }

  // ------------------------------------------------------ item text

  /**
   * Read a carried book or letter and return its text. The item is the
   * `bag`/`slot` pair `state.bag()` lists, or its name in place of `bag`.
   * A page item (the template's `pageText`) goes the way a client reads it:
   * `CMSG_READ_ITEM`, the server's `SMSG_READ_ITEM_OK`, then the client's
   * `CMSG_PAGE_TEXT_QUERY` on the first page, which the core answers page by
   * page down the chain. Anything else is asked for its player-written text
   * (`CMSG_ITEM_TEXT_QUERY`, a mailed letter); an empty answer is
   * `not_readable`. The pages stay in `state.itemTexts()` afterwards.
   */
  async readItem(bagOrName: number | string, slot?: number | ReadItemOptions, options: ReadItemOptions = {}): Promise<WithResolved<ReadItemResult>> {
    if (slot !== null && typeof slot === "object") {
      options = slot;
      slot = undefined;
    }
    const timeout = options.timeout ?? 10_000;
    const where = resolveItemSlot(this.state.bag().items, bagOrName, slot, "readItem(bagOrName, slot?)", "state.bag()");
    if ("refusal" in where) {
      this.noteActionHint("readItem", "no_item", where.refusal);
      return { ok: false, status: "no_item", hint: where.refusal };
    }
    const row = this.state.bag().items.find((i) => i.bag === where.bag && i.slot === where.slot);
    if (row === undefined) {
      const hint = `readItem: nothing is carried at bag ${where.bag} slot ${where.slot} — state.bag() lists what is`;
      this.noteActionHint("readItem", "no_item", hint);
      return { ok: false, status: "no_item", hint };
    }
    const item = { bag: row.bag, slot: row.slot, guid: row.guid, itemId: row.itemId, name: row.name };
    const label = JSON.stringify(row.name ?? `item ${row.itemId ?? "?"}`);
    const firstPage = row.itemId === undefined ? undefined : this.state.items.get(row.itemId)?.value.pageText;
    const sinceSeq = this.events.recent(1)[0]?.seq;
    const after = (e: StreamEvent) => !isDecodeError(e.data) && (sinceSeq === undefined || e.seq > sinceSeq);
    if (firstPage !== undefined && firstPage !== 0) {
      await this.raw("CMSG_READ_ITEM", [{ u8: row.bag }, { u8: row.slot }]);
      const ack = await this.waitEvent(
        (e) =>
          after(e) &&
          (((isEvent(e, "SMSG_READ_ITEM_OK") || isEvent(e, "SMSG_READ_ITEM_FAILED")) && (e.data as ReadItemData).guid === row.guid) ||
            isEvent(e, "SMSG_INVENTORY_CHANGE_FAILURE")),
        { timeout, description: `the server's answer to reading ${label} (SMSG_READ_ITEM_OK / _FAILED)` },
      );
      if (!isEvent(ack, "SMSG_READ_ITEM_OK")) {
        const code = isEvent(ack, "SMSG_INVENTORY_CHANGE_FAILURE") ? (ack.data as InventoryChangeFailureData).result : undefined;
        const why = code === undefined ? "the server refused the read" : (inventoryResultText(code) ?? `inventory error ${code}`);
        const hint = `${label} cannot be read: ${why} — a level or class requirement on the item, or it is not a book`;
        this.noteActionHint("readItem", "not_readable", hint);
        return withResolved(where, { ok: false, status: "not_readable", hint });
      }
      await this.raw("CMSG_PAGE_TEXT_QUERY", [{ u32: firstPage }, { guid: row.guid }]);
      await this.waitEvent(
        (e) => after(e) && isEvent(e, "SMSG_PAGE_TEXT_QUERY_RESPONSE") && (e.data as PageTextQueryResponseData).nextPageId === 0,
        { timeout, description: `the last page of ${label} (SMSG_PAGE_TEXT_QUERY_RESPONSE with nextPageId 0)` },
      );
      const text = this.state.itemTexts().find((t) => t.guid === row.guid);
      const pages = text?.pages ?? [];
      return withResolved(where, { ok: true, status: "read", item, pages, text: pages.join("\n\n") });
    }
    await this.raw("CMSG_ITEM_TEXT_QUERY", [{ guid: row.guid }]);
    const reply = await this.waitEvent(
      (e) => after(e) && isEvent(e, "SMSG_ITEM_TEXT_QUERY_RESPONSE") && ((e.data as ItemTextQueryResponseData).guid ?? row.guid) === row.guid,
      { timeout, description: `the text of ${label} (SMSG_ITEM_TEXT_QUERY_RESPONSE)` },
    );
    const d = reply.data as ItemTextQueryResponseData;
    if (!d.found || d.text === undefined || d.text.length === 0) {
      const hint = `${label} has nothing to read: it is neither a book or letter with pages nor a mailed letter with text — ` +
        `a readable item's tooltip (state.items.get(itemId)) carries a pageText`;
      this.noteActionHint("readItem", "not_readable", hint);
      return withResolved(where, { ok: false, status: "not_readable", hint });
    }
    return withResolved(where, { ok: true, status: "read", item, pages: [d.text], text: d.text });
  }

  /**
   * The raw-action escape hatch. Sends one client opcode
   * from the module's allowlist (module/PROTOCOL.md, "raw") with a body you
   * build: a hex string, bytes, or a field list the SDK packs little-endian —
   * `[{ u32: 5 }, { guid: unit.guid }, { cstring: "text" }]`. The ack means
   * "queued into the stock handler"; whatever the server answers arrives on
   * the event stream only if its opcode is whitelisted there, so an
   * unanswered raw action is the signal to ask for a surface, not a failure.
   *
   * Opcodes that already have a method (`castSpell`, `say`, `lootAll`, …) are
   * not on the allowlist: one audited path per opcode.
   *
   * A `guid`/`packedGuid` field also takes the name of something in view, the
   * same referent a helper takes and through the same resolver — a name is a
   * referent wherever a guid is one (METHODOLOGY). Nothing else in the payload
   * is touched: a `cstring` is a mail recipient or an invite target, usually
   * someone not in view, and a `u64` is not a referent at all. The opcode name
   * is never fuzzed either. Two matches refuse and name both; the answer
   * carries `resolved` for each field a name resolved.
   */
  raw(opcode: string, payload: RawPayload = ""): Promise<RawActionResponse> {
    const op = rawOpcodeSchema.safeParse(opcode);
    if (!op.success) {
      throw new TypeError(
        `raw(opcode, payload): opcode must be a CMSG_* (or bidirectional MSG_*) name (got ${JSON.stringify(opcode)}) — ` +
          `see module/PROTOCOL.md "raw" for the allowlist`,
      );
    }
    const named = this.resolveRawGuids(op.data, payload);
    const body = rawPayloadSchema.safeParse(named.payload);
    if (!body.success) {
      throw new TypeError(
        `raw(${opcode}, payload): payload must be a hex string, a Uint8Array, or a list of ` +
          `{ u8 | u16 | u32 | i32 | f32 | u64 | guid | packedGuid | cstring | bytes } fields — ` +
          body.error.issues.map((i) => `${i.path.join(".") || "payload"}: ${i.message}`).join("; "),
      );
    }
    const hexPayload = encodeRawPayload(body.data);
    // The trade window's own half (`state.tradeSent`): whom an initiate asked,
    // before the send, as a refusal can beat the ack; what was placed, after.
    const trade = TRADE_OWN_OPCODES.has(op.data);
    if (trade && op.data === "CMSG_INITIATE_TRADE") this.state.tradeSent(op.data, hexPayload);
    return this.request(
      "POST",
      "/action",
      { token: this.token, action: "raw", opcode: op.data, payload: hexPayload },
      actionResponseSchema,
    ).then((ack) => {
      if (trade && op.data !== "CMSG_INITIATE_TRADE") this.state.tradeSent(op.data, hexPayload);
      return {
        ...ack,
        opcode: op.data,
        payload: hexPayload,
        ...(named.resolved.length > 0 ? { resolved: named.resolved } : {}),
      };
    });
  }

  /**
   * Turn any name sitting in a raw payload's `guid`/`packedGuid` field into
   * the guid it names, and report the ones that needed fuzz. Only those two
   * field kinds: `cstring` carries player names the server resolves itself
   * (a mail recipient, a group invite) and rewriting one against what is in
   * view would silently retarget a valid call, and `u64` is a 64-bit value
   * rather than a referent. A hex or byte payload is already encoded and is
   * passed through untouched.
   */
  private resolveRawGuids(
    opcode: string,
    payload: RawPayload,
  ): { payload: RawPayload; resolved: ResolvedRef[] } {
    if (!Array.isArray(payload)) return { payload, resolved: [] };
    const resolved: ResolvedRef[] = [];
    const fields = payload.map((field) => {
      if (field === null || typeof field !== "object") return field;
      for (const key of ["guid", "packedGuid"] as const) {
        const value = (field as Record<string, unknown>)[key];
        if (typeof value !== "string" || GUID_TEXT.test(value.trim())) continue;
        const ref = this.targetRef(value, `raw(${opcode}, [{ ${key} }])`);
        if (ref.resolved !== undefined) resolved.push(ref.resolved);
        return { ...(field as object), [key]: ref.guid } as RawField;
      }
      return field;
    });
    return { payload: fields, resolved };
  }

  /**
   * POST /character-delete — delete a character by name through the real
   * `CMSG_CHAR_DELETE` path. Not the session token: the module stands up its
   * own parked session, so this takes (and defaults) a throwaway one per
   * attempt.
   *
   * Retrying is in here rather than in the caller because the retry is a
   * property of the module's contract, not of any one script: for up to about
   * a minute after logout the core still tracks an offline session for the
   * character and silently ignores the delete, which surfaces as `504 timeout`
   * — or, if the module's internal wait outlasts `requestTimeoutMs`, as an
   * aborted request. `account_in_use` is the same not-yet-released transient
   * seen from the other side (the parked session finds the account still
   * held), so all three are retried. Anything else the module says
   * (`character_not_found`, a `char_delete_failed_code_<N>`) is a real answer
   * and is thrown straight out.
   */
  async deleteCharacter(
    character: string,
    options: DeleteCharacterOptions = {},
  ): Promise<CharacterDeleteResponse> {
    const attempts = options.attempts ?? 8;
    const retryDelay = options.retryDelayMs ?? 3000;
    let last: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0 || options.initialDelayMs !== undefined) {
        await sleep(attempt === 0 ? (options.initialDelayMs ?? 0) : retryDelay);
      }
      try {
        const res = await this.request(
          "POST",
          "/character-delete",
          {
            // A fresh token per attempt: a reused one can still be held by the
            // parked session the previous attempt timed out on.
            token: `${this.token}-del${attempt}`,
            character,
            // Bound account wins here too: a run must only ever
            // delete on its assigned account. Deleting on the wrong (idle)
            // account is a cross-account hazard even though character-delete
            // refuses an account another live token holds. Unbound, the
            // caller's option (else the module default) stands.
            account: this.#boundAccount ?? options.account,
            ...this.#gmOptIn(),
          },
          characterDeleteResponseSchema,
        );
        if (res.deleted) return res;
        last = new Error(`module answered ok without deleted:true for ${character}`);
      } catch (e) {
        // `account_in_use` is the same not-yet-released transient as `timeout`:
        // the core holds a logged-out session for ~60s (PROTOCOL.md).
        const retryable =
          e instanceof WrathTransportError ||
          (e instanceof WrathRequestError && (e.code === "timeout" || e.code === "account_in_use"));
        if (!retryable) throw e;
        last = e;
      }
    }
    throw new WrathTransportError(
      `character-delete for ${character} never returned deleted:true in ${attempts} attempts` +
        ` (last: ${String(last)})`,
      { method: "POST", path: "/character-delete", cause: last },
    );
  }

  /**
   * POST /lease — operator only (the caller's `secret` must be the port
   * secret). Binds this client's token to `account` (the bound account when
   * set, else the module default) and returns the session secret a
   * session-class client for the same token should be constructed with. The
   * runner calls this once per launch and hands `secret` to the snippet
   * child; a snippet has no use for it (its own class is refused with
   * `403 operator_only`). A client connected with `allowGm` leases with
   * the GM opt-in, which the token's session-class creates then inherit.
   * See module/PROTOCOL.md, "Authentication".
   */
  lease(account?: string): Promise<LeaseResponse> {
    const bound = this.#boundAccount ?? account;
    return this.request(
      "POST",
      "/lease",
      { token: this.token, ...(bound === undefined ? {} : { account: bound }), ...this.#gmOptIn() },
      leaseResponseSchema,
    );
  }

  /** `{ allowGm: true }` when this client was connected with the GM opt-in, else nothing: off is the field's absence. */
  #gmOptIn(): { allowGm?: true } {
    return this.#allowGm ? { allowGm: true } : {};
  }

  /** DELETE /lease — operator only. Revokes this token's session secret; a live session is untouched. */
  releaseLease(): Promise<ReleaseLeaseResponse> {
    return this.request("DELETE", "/lease", { token: this.token }, releaseLeaseResponseSchema);
  }

  /** DELETE /session — log the character out (a real client-style disconnect). */
  deleteSession(): Promise<DeleteSessionResponse> {
    return this.request(
      "DELETE",
      "/session",
      { token: this.token },
      deleteSessionResponseSchema,
    );
  }

  /** Alias for `deleteSession`, which is what it means in game terms. */
  logout(): Promise<DeleteSessionResponse> {
    return this.deleteSession();
  }

  /** Close the event stream. Does not log the character out. */
  close(): void {
    this.events.close();
    if (this.statusFlushTimer !== undefined) clearTimeout(this.statusFlushTimer);
    if (this.multipleTimer !== undefined) clearTimeout(this.multipleTimer);
    this.statusFlushTimer = undefined;
    this.multipleTimer = undefined;
    this.statusPending.clear();
  }

  // --------------------------------------------------------------- helpers
  //
  // Only what the current protocol supports. No speculative helpers
  // (docs/ARCHITECTURE.md): a helper is added when a run needed it.

  /**
   * Wait for a chat line. `match` is either an exact message string or a
   * predicate over the decoded entry. Searches events already received before
   * waiting, so it is safe to call after the action has been acked — and an
   * old line that matches answers at once (two members of the 2026-10-20
   * party got a stale line back in 1ms). `{ includeBuffered: false }` waits
   * for a new line only.
   *
   * The predicate sees, and the call returns, the entry as `state.chat` shows
   * it: a player sender named by the name query's answer or the group roster
   * (`StateCache.namedChatEntry`). A line whose sender had no name yet is
   * tested again when that sender's name query answers, so
   * `m => m.senderName === "Name"` matches a line that arrived first. An
   * achievement line is tested again when the `SMSG_ACHIEVEMENT_EARNED` that
   * names its achievement lands, which the server sends just after the line.
   */
  async waitForChat(
    match: string | ((entry: ChatEntry) => boolean),
    options: WaitForChatOptions = {},
  ): Promise<ChatEntry> {
    const predicate = typeof match === "string" ? (e: ChatEntry) => e.message === match : match;
    // Lines this wait has tested with no sender name, by sender guid, to be
    // tested again once that guid's name query answers; and achievement lines
    // by achievement id, to be tested again once an earn names it. Kept as
    // they came off the wire, so the retest fills them from scratch.
    const unnamed = new Map<string, ChatEntry[]>();
    const unlinked = new Map<number, ChatEntry[]>();
    let hit: ChatEntry | undefined;
    const test = (line: ChatEntry): boolean => {
      const shown = this.state.namedChatEntry(line);
      if (!predicate(shown)) return false;
      hit = shown;
      return true;
    };
    await this.waitEvent(
      (e) => {
        if (isDecodeError(e.data)) return false;
        // A name that arrives after the line: the sender's name query
        // answering, or the group roster naming a party member.
        const retest = (guids: Iterable<string>): boolean => {
          for (const guid of [...guids]) {
            for (const line of unnamed.get(guid) ?? []) {
              if (this.state.namedChatEntry(line).senderName === undefined) continue;
              unnamed.delete(guid);
              if (test(line)) return true;
            }
          }
          return false;
        };
        if (isEvent(e, "SMSG_NAME_QUERY_RESPONSE")) return retest([(e.data as NameQueryResponseData).guid]);
        if (isEvent(e, "SMSG_GROUP_LIST")) return retest(unnamed.keys());
        if (isEvent(e, "SMSG_ACHIEVEMENT_EARNED")) {
          const id = (e.data as AchievementEarnedData).achievement.achievementId;
          const lines = unlinked.get(id) ?? [];
          unlinked.delete(id);
          return lines.some(test);
        }
        if (!isEvent(e, "SMSG_MESSAGECHAT")) return false;
        const line = toChatEntry(e.seq, e.ts, e.data as ChatFields);
        if (test(line)) return true;
        if (this.state.namedChatEntry(line).senderName === undefined) {
          unnamed.set(line.senderGuid, [...(unnamed.get(line.senderGuid) ?? []), line]);
        }
        if (ACHIEVEMENT_CHAT_TYPES.has(line.type) && line.achievementId !== undefined) {
          unlinked.set(line.achievementId, [...(unlinked.get(line.achievementId) ?? []), line]);
        }
        return false;
      },
      {
        description:
          typeof match === "string" ? `a chat line saying ${JSON.stringify(match)}` : "a matching chat line",
        ...options,
      },
    );
    return hit as ChatEntry;
  }

  /**
   * Walk to a world position and wait for the server's verdict.
   *
   * Issues `move_to`, then resolves on the `WB_MOVE_RESULT` carrying the same
   * `moveId`. The result is *returned*, not thrown, for every outcome the game
   * decides — see `MoveResult` for why. Still thrown:
   *
   *   - `WrathRequestError` — the request was refused before anything moved
   *     (`missing_position`, `not_in_world`, `no_session`, …).
   *   - `EventTimeoutError` — no result arrived within `timeout`. That is not
   *     an outcome, it is the *absence* of one: the character may well still be
   *     walking, and pretending otherwise (a synthetic `status: "timeout"`)
   *     would put an SDK invention in a field that otherwise only ever holds
   *     the module's own words.
   *
   * A `moveTo` issued while another is running supersedes it; the older call
   * resolves with `status: "superseded"`.
   */
  async moveTo(target: MoveTarget, options: MoveToOptions = {}, ...rest: unknown[]): Promise<MoveResult> {
    // Repair moveTo(x, y, z) → moveTo({ x, y, z }) before anything else; a
    // legitimate two-arg call passes rest empty and is untouched.
    const repaired = repairThreeArgMove(target, options, rest);
    if (repaired !== null) {
      target = repaired.point;
      options = repaired.options;
    }
    const resolved = resolveMoveTarget(target, this.state, "moveTo");
    if ("unknown" in resolved) {
      this.noteActionHint("moveTo", "unknown_target", resolved.unknown);
      return { ok: false, status: "unknown_target", hint: resolved.unknown };
    }
    if (this.isCorpse()) {
      this.noteActionHint("moveTo", "dead", DEAD_MOVE_HINT, undefined, BY_DEATH);
      return { ok: false, status: "dead", hint: DEAD_MOVE_HINT };
    }
    const point = resolved.point;
    const repeat = this.recallMoveRejection(point);
    if (repeat !== null) {
      // The same refusal, tallied like the call it is, and no request. The
      // `stop()` the status would otherwise send is skipped with it: the
      // remembered refusal already sent one and the character has not moved
      // since, so a second is a second packet for the same repair. Answered
      // when the window runs out rather than at once, so a loop that re-asks
      // waits instead of spinning (see `MOVE_REJECTION_MEMO_MS`); the ambient
      // signal ends the wait, and nothing is walking to stop.
      const windowLeft = repeat.at + MOVE_REJECTION_MEMO_MS - Date.now();
      await this.sleepAborting(windowLeft, "a repeated moveTo's remembered refusal");
      this.noteActionHint("moveTo", repeat.status, repeat.recipe, point);
      return repeat.result;
    }
    // Notes that belong on whatever verdict comes back: a stale-position
    // fallback, and the budget estimate below. They explain the call, so they
    // ride the `hint` rather than changing the module's status (the status
    // vocabulary is the module's word).
    const extras: string[] = [];
    if (resolved.note !== undefined) extras.push(resolved.note);
    const from = this.state.self.position?.value;
    const budgetMs = this.remainingBudgetMs();
    // Said only of a move that walked (below): a refusal at planning moved
    // nothing, so a timeout too short for the walk was never the problem.
    let timeoutNote: string | undefined;
    if (from !== undefined) {
      const yards = distance2d(from, point);
      const walkMs = (yards / RUN_SPEED_YPS) * 1000;
      // A caller-set timeout below the straight-line walk plus mesh slack will
      // expire on a move that is still going: the path the server walks is
      // typically 1.5–2× the straight line (fleet-nav-probe-freeplay-sonnet
      // -20260823-c4: 27/27 timeouts had their verdict arrive afterwards).
      if (options.timeout !== undefined && options.timeout < walkMs * 1.5) {
        timeoutNote = (
          `this move was ~${Math.round(yards)}y in a straight line — about ${Math.round(walkMs / 1000)}s at ` +
            `${RUN_SPEED_YPS}yd/s — against the ${Math.round(options.timeout / 1000)}s timeout it was given, ` +
            `and mesh paths are typically 1.5–2× the straight line. A move this long often outlasts a timeout ` +
            `that short: use the default timeout, or sdk.moveToAsync(target) and poll state.self.position.`
        );
      }
    }
    const withNotes = (hint?: string): string | undefined => {
      const all = hint === undefined ? extras : [hint, ...extras];
      return all.length === 0 ? undefined : all.join(" ");
    };
    const epoch = this.events.epoch;
    // Stream position before the move: a portal's SMSG_NEW_WORLD can land
    // before the WB_MOVE_RESULT that says `transferred`, so the transfer wait
    // has to admit packets from here on, not from the result on.
    const sinceSeq = this.state.lastSeq;
    // Dispatch and wait for the verdict; issued once, and a second time with
    // `force` when the first answer is a `drop` the fall estimate allows.
    const issue = async (force: boolean): Promise<StreamEvent> => {
      const { ack } = await this.postMoveTo(point, resolved.guid, force, options.fly === true);
      // The match is the moveId within the current session epoch, and the buffer
      // is searched: a result can land while the POST response is still in
      // flight (an immediate `target_off_mesh` does exactly that). No `sinceSeq` bound —
      // `seq` restarts when a token's session is recreated, so any seq-based
      // floor can outrun the very event it is meant to admit. `moveId` alone is
      // not enough either: the module's generator is per-session and restarts on
      // recreate, so after a relog the buffer can hold a byte-identical stale
      // result from the previous session (observed in night-opus-1: 8s-timeout
      // probes "resolving" in 59ms against pre-relog payloads). The epoch,
      // advanced on every session boundary, is what scopes the match to the
      // session that issued this ack — and the match is *exact*, not a floor:
      // a floor would still let a waiter left pending across a teardown/recreate
      // resolve against a LATER session's colliding moveId (the module's
      // generator restarts at 1 per session). A move whose session is gone has
      // no verdict; timing out is the honest outcome.
      let event: StreamEvent;
      try {
        event = await this.waitEvent(
          (e) =>
            isEvent(e, "WB_MOVE_RESULT") &&
            !isDecodeError(e.data) &&
            (e.data as MoveResultData).moveId === ack.moveId,
          {
            timeout: options.timeout ?? DEFAULT_MOVE_TIMEOUT_MS,
            epoch,
            description: `the WB_MOVE_RESULT for moveId ${ack.moveId} (move_to verdict)`,
          },
        );
      } catch (err) {
        // How far this walk got, shared by both branches below: an abort and a
        // timeout are both the absence of a verdict, and the caller needs the
        // same two facts either way.
        // The route's length, when the module has said it on a progress event
        // of this move: "still to go" in a straight line understates a tunnel.
        const progressed = this.events
          .recent(500)
          .filter((e) => e.seq > sinceSeq && isEvent(e, "WB_MOVE_PROGRESS") && !isDecodeError(e.data))
          .findLast((e) => (e.data as MoveProgressData).moveId === ack.moveId);
        const progress = walkProgress(
          from,
          this.state.self.position?.value,
          point,
          (progressed?.data as MoveProgressData | undefined)?.pathLength,
          moveEtaMs(progressed),
        );
        if (err instanceof EventTimeoutError) {
          // The timeout is not "the move failed": the character is still walking
          // and the verdict is still coming. Saying so stops the model from
          // issuing a fresh moveTo that supersedes a move about to succeed.
          err.message =
            `${err.message} — ${progress}; the character is still walking and this move's verdict will arrive ` +
            `later. Mesh paths are typically 1.5–2× the straight line; use the default timeout, or ` +
            `sdk.moveToAsync(target) and poll state.self.position.`;
        }
        // An abort mid-walk (the runner abandoning the snippet that issued this
        // move) must not leave the character walking on its own: issue the
        // existing `stop` — no game semantics beyond "stop walking" — and let
        // the abort propagate. Its ack is not awaited: the signal holder has
        // already moved on, and a refusal (`no_session`, …) has nothing to add.
        if (err instanceof EventAbortedError) {
          void this.stop().catch(() => {});
          // The abandoning caller (the runner's snippet timeout) sees only the
          // error, so the error is where the two facts it needs go: how far this
          // walk got, and the call that would have survived.
          // `moveAbandon` carries the same sentence structurally, for the sandbox
          // to splice into its abandon notice.
          const note =
            `a moveTo was still walking when this was abandoned: ${progress}. A move that long does not fit one ` +
            `snippet — issue it with sdk.moveToAsync(target), or from a background routine, and poll ` +
            `state.self.position (or watch the WB_MOVE_RESULT event) instead of awaiting it inline.`;
          err.message = `${err.message} — ${note}`;
          (err as { moveAbandon?: string }).moveAbandon = note;
        }
        throw err;
      }
      return event;
    };
    // The budget note, judged by the walk's time when the module says it
    // (`etaMs`: a swim is slower than the run speed, a mount faster), else by
    // the route's length (`pathLength`) at run speed, else by the straight
    // line: a mine's 165y line was a 660y walk, and the line alone said nothing.
    // Else, a route far longer than the straight line says both numbers
    // (`longRouteNote`); the budget note already names both when it fires.
    const noteBudget = (verdictEvent: StreamEvent) => {
      if (from === undefined) return;
      const verdict = verdictEvent.data as MoveResultData;
      const straight = distance2d(from, point);
      const eta = moveEtaMs(verdictEvent);
      const budget = budgetMs === undefined ? undefined : walkBudgetNote(straight, verdict.pathLength, budgetMs, eta);
      const longRoute = verdict.pathLength === undefined ? undefined : longRouteNote(point, straight, verdict.pathLength, eta);
      // The long route reaches the harness block once per move whether or not
      // the result is read (operator, 2026-10-20), as a note on a move that
      // went ahead, never a refusal (operator, 2026-11-18); the result's hint
      // carries the budget note instead when that one already names the route.
      if (longRoute !== undefined) this.noteActionHint("moveTo", "long_route", longRoute, point, A_NOTE);
      const note = budget ?? longRoute;
      if (note !== undefined) extras.push(note);
    };
    let event = await issue(options.force === true);
    let data = event.data as MoveResultData;
    // A ledge the module refused: judge the fall from the facts it gave (the
    // step, the character's own Safe Fall) against own health, the way the
    // server will charge it, and take it when it would not bring the
    // character near death. The module stays a packet bridge — it reports
    // the ledge; what a fall costs is a game rule and lives here.
    let dropJudgement: DropJudgement | undefined;
    if (status_(data) === "drop" && options.force !== true) {
      dropJudgement = judgeDrop(this.state, data);
      if (dropJudgement.take) {
        const took = dropJudgement.note;
        event = await issue(true);
        data = event.data as MoveResultData;
        // The forced re-issue refused another step (a climb, a foot under the
        // ground): that verdict is the answer, in its own words. The first
        // judgement is about a drop that was not taken, and force was already
        // spent, so neither its note nor its offer of force is said.
        if (status_(data) === "drop" || isClimb(data)) dropJudgement = undefined;
        else extras.push(took);
      }
    }
    const status: MoveStatus = data.status;
    // Only a move that walked can have outlasted the budget: a refusal at
    // planning moved nothing, and the note's "dispatch it with moveToAsync"
    // would point a too_far at a call with the same cap.
    if (!refusedUnmoved(data)) {
      if (timeoutNote !== undefined) extras.push(timeoutNote);
      noteBudget(event);
    }
    const position: UnitPosition = {
      x: data.pos.x,
      y: data.pos.y,
      z: data.pos.z,
      o: data.pos.o,
    };
    const common = {
      moveId: data.moveId,
      position,
      seq: event.seq,
      ts: event.ts,
      ...(data.pathLength !== undefined ? { pathLength: data.pathLength } : {}),
      ...(data.mover !== undefined ? { mover: data.mover } : {}),
      ...(data.flight === true ? { flight: true } : {}),
      ...(data.swimming === true ? { swimming: true as const } : {}),
    };
    if (status === "arrived") {
      // A portal this walk crossed that refused a ghost: the arrival is the
      // walk's, and the refusal rides its hint (the harness block has it too).
      const crossed = this.events.recent(500).filter((e) => e.seq > sinceSeq && e.seq <= event.seq);
      if (crossed.some((e) => e.opcode === "SMSG_CORPSE_NOT_IN_INSTANCE")) extras.push(corpseNotInInstanceHint(this.state));
      // The same for a portal refused in words; its lines arrive one packet each.
      const lines = crossed
        .filter((e) => isEvent(e, "SMSG_AREA_TRIGGER_MESSAGE") && !isDecodeError(e.data))
        .map((e) => (e.data as AreaTriggerMessageData).text);
      if (lines.length > 0) extras.push(areaTriggerRefusalHint(lines));
      const aboard = data.onTransport !== undefined ? { onTransport: data.onTransport } : {};
      if (data.meshZ === undefined) {
        const hint = withNotes();
        return { ok: true, status: "arrived", ...common, ...aboard, ...(hint !== undefined ? { hint } : {}) };
      }
      const hint = withNotes(meshZHint(point, data.meshZ, position.z));
      return {
        ok: true,
        status: "arrived",
        ...common,
        ...aboard,
        meshZ: data.meshZ,
        ...(hint !== undefined ? { hint } : {}),
      };
    }
    if (status === "transferred") {
      // Postcondition, not dispatch: resolve only once the server has named
      // the new map. A transfer that never completes is a
      // typed `ok: false` from waitForTransfer, surfaced with the move status
      // intact so the caller sees both facts.
      const transfer = await this.waitForTransfer({ timeout: options.timeout ?? 90_000, sinceSeq, epoch });
      if (transfer.ok) {
        return {
          ok: true,
          status: "transferred",
          ...common,
          to: transfer.to,
          hint: withNotes(
            `a portal took the character to map ${transfer.to.map} at (${fmtXY(transfer.to)}); ` +
              `state.self.position is on the new map now. Coordinates from the old map no longer apply.`,
          ) as string,
        };
      }
      this.noteActionHint("moveTo", "transferred", transfer.hint, point);
      return { ok: false, status: "transferred", ...common, hint: withNotes(transfer.hint) };
    }
    if (status === "teleported") {
      // A same-map port: no SMSG_NEW_WORLD is coming, so waiting for one
      // (what `transferred` does) would be a full-timeout hang ending in a
      // false "still pending". The arrival point is the
      // server's own MSG_MOVE_TELEPORT_ACK, sent before the result — so this
      // is a buffer lookup from before the move, and the short timeout only
      // covers a module that did not serve it.
      const landed = await this.waitOwnTeleportAck(sinceSeq, epoch, 5_000);
      if (landed !== undefined) {
        return {
          ok: true,
          status: "teleported",
          ...common,
          to: landed,
          hint: withNotes(
            `a same-map teleport took the character to (${fmtXY(landed)}); state.self.position already ` +
              `reflects it. The destination (${fmtXY(point)}) was not reached — decide again from here.`,
          ) as string,
        };
      }
      const teleportHint =
        `a same-map teleport took the character mid-move, but no MSG_MOVE_TELEPORT_ACK with its arrival ` +
        `point was observed. state.self.position may be stale until the next move result; the ` +
        `destination (${fmtXY(point)}) was not reached.`;
      this.noteActionHint("moveTo", "teleported", teleportHint, point);
      return { ok: false, status: "teleported", ...common, hint: withNotes(teleportHint) };
    }
    if (MOVE_LEAVES_NO_STOP.has(status)) {
      // Nothing moved — and that is exactly when the character can be left
      // *flagged* as moving. `DoMoveTo` finishes an in-flight move with
      // `superseded` without sending `MSG_MOVE_STOP`, and a request that fails
      // at planning time sends no packet at all, so the server's last movement
      // word stays `MSG_MOVE_HEARTBEAT | MOVEMENTFLAG_FORWARD`: `isMoving()`
      // remains true and every subsequent cast answers `SMSG_CAST_FAILED`
      // result 51 (SPELL_FAILED_MOVING), forever. Observed in
      // fleet-nav-probe-sonnet-20260822-c3: a walking move superseded by a
      // 200-point sweep that all failed `start_off_mesh`, then ~10 minutes of
      // Hearthstone `use_item` answering 51 while stationary, ended by one
      // `stop`. The repair is deterministic: after a move
      // that did not move, "stop walking" has exactly one reading, it is what a
      // client sends when its run ends, and it is a no-op if the character was
      // already still. `superseded` is deliberately not in the set — a newer
      // move is walking by then, and stopping it would change game semantics.
      // Awaited, not fired-and-forgotten: the ack means the module has queued
      // the packet, and per-session packets are processed in order, so awaiting
      // is what puts the stop ahead of the caller's next action. Never a sleep.
      // A refusal (`no_session`, `not_in_world`) has nothing to add to a move
      // verdict that already failed. If a *concurrent* moveTo started walking
      // while this probe was failing, this stop ends it and that caller reads
      // a typed `stopped` — visible, never a silent wrong value, and cheaper
      // than the ten dead minutes the leftover flag cost.
      await this.stop().catch(() => {});
    }
    const recipe = this.moveRecipe(status, point, data, dropJudgement);
    // Recorded before the call-specific notes are folded in: the recipe is what
    // the model needs and what dedupes; the notes are per-call (see ActionHint).
    // Not the steering (`MOVE_STEERED`): the result alone says it.
    if (!MOVE_STEERED.has(status)) this.noteActionHint("moveTo", status, recipe, point, this.movedDied(status) ? BY_DEATH : undefined);
    const hint = withNotes(recipe);
    const reachedPos = data.reachedPos ? { x: data.reachedPos.x, y: data.reachedPos.y, z: data.reachedPos.z } : undefined;
    const nearest =
      data.nearest === undefined ? undefined : data.nearest === null ? null : { x: data.nearest.x, y: data.nearest.y, z: data.nearest.z };
    const result: MoveResult = {
      ok: false,
      status,
      ...common,
      ...(reachedPos !== undefined ? { reachedPos } : {}),
      ...(data.door !== undefined ? { door: moveDoor(data.door) } : {}),
      ...(data.dz !== undefined ? { dz: data.dz } : {}),
      ...(data.surfaceZ !== undefined ? { surfaceZ: data.surfaceZ } : {}),
      ...(nearest !== undefined ? { nearest } : {}),
      ...(data.swim === true ? { swim: true } : {}),
      ...(hint !== undefined ? { hint } : {}),
    };
    if (refusedUnmoved(data)) {
      // Nothing moved, so this verdict is about a position and a destination
      // that both still hold: remember it for the repeat (see
      // `MOVE_REJECTION_MEMO_MS`). The refusal's own `pos` is already folded
      // into the cache, so `recallMoveRejection` compares like with like.
      const here = this.state.self.position?.value;
      if (here !== undefined) {
        // Pointer-free: a repeat is a later refusal of the stretch this one is in.
        const replay =
          recipe === undefined
            ? { recipe, result }
            : { recipe: withoutUnstuckPointer(recipe), result: hint === undefined ? result : { ...result, hint: withoutUnstuckPointer(hint) } };
        this.lastMoveRejection = { point, from: here, at: Date.now(), status, ...replay };
      }
    }
    return result;
  }

  /**
   * The remembered refusal, when this `moveTo` is the same question again: the
   * same destination, from the same spot, inside `MOVE_REJECTION_MEMO_MS`. Null
   * whenever any of the three fails — and a memory that fails on time or on
   * position is dropped, because neither can come back.
   *
   * Only `moveTo` reads this. `moveToAsync` acks with a `moveId` the module
   * mints, and there is no honest way to answer one without dispatching: an
   * invented id is precisely the class of value the SDK never returns.
   */
  private recallMoveRejection(point: MovePoint): typeof this.lastMoveRejection {
    const memo = this.lastMoveRejection;
    if (memo === null) return null;
    // `>=`, so a remembered answer always has at least a millisecond of its
    // window left to wait out — never an instant one.
    if (Date.now() - memo.at >= MOVE_REJECTION_MEMO_MS) {
      this.lastMoveRejection = null;
      return null;
    }
    const here = this.state.self.position?.value;
    // No position to compare is no claim that the character stood still.
    if (here === undefined) return null;
    if (!samePointish(here, memo.from)) {
      this.lastMoveRejection = null;
      return null;
    }
    return samePointish(point, memo.point) ? memo : null;
  }

  /**
   * The arrival point of a same-map teleport: the server's `MSG_MOVE_TELEPORT_ACK`
   * under our own guid after `sinceSeq`, or undefined when none shows within
   * `timeout`. The packet precedes the `teleported` move result, so this is
   * normally a buffer lookup.
   */
  private async waitOwnTeleportAck(sinceSeq: number, epoch: number, timeout: number): Promise<UnitPosition | undefined> {
    try {
      const event = await this.waitEvent(
        (e) =>
          e.seq > sinceSeq &&
          isEvent(e, "MSG_MOVE_TELEPORT_ACK") &&
          !isDecodeError(e.data) &&
          this.state.self.guid !== undefined &&
          (e.data as MoveUpdateData).guid === this.state.self.guid,
        { timeout, epoch, description: "MSG_MOVE_TELEPORT_ACK for self (same-map teleport arrival)" },
      );
      const d = event.data as MoveUpdateData;
      return { x: d.pos.x, y: d.pos.y, z: d.pos.z, o: d.pos.o };
    } catch (err) {
      if (err instanceof EventTimeoutError) return undefined;
      throw err;
    }
  }

  /**
   * Wait for a map transfer to complete, with a typed verdict.
   *
   * Resolves on `SMSG_NEW_WORLD` (the server's announcement of the new map
   * and arrival point, already folded into `state.self.position`) once the
   * WB_AREA after it has named the map in `state.self.map`, or on
   * `SMSG_TRANSFER_ABORTED`; a deadline with a transfer pending is `waiting`,
   * a deadline with no transfer announced at all is `no_transfer`, and an
   * arrival on a map other than `expectMap` is `wrong_map`. Never sleeps.
   *
   * Earned by the travel probe (`infra/smoke/travel.ts`):
   * every version of it before this helper creep-walked into the tram portal
   * and slept 1.5s per step to see whether a teleport had landed.
   */
  async waitForTransfer(options: WaitForTransferOptions & { epoch?: number } = {}): Promise<TransferResult> {
    const sinceSeq = options.sinceSeq ?? this.state.lastSeq;
    const epoch = options.epoch ?? this.events.epoch;
    const timeout = options.timeout ?? 15_000;
    const after = (e: StreamEvent) => e.seq > sinceSeq && !isDecodeError(e.data);
    let event: StreamEvent;
    try {
      event = await this.waitEvent(
        (e) =>
          after(e) &&
          (isEvent(e, "SMSG_NEW_WORLD") || isEvent(e, "SMSG_TRANSFER_ABORTED") || isEvent(e, "SMSG_AREA_TRIGGER_MESSAGE")),
        {
          timeout,
          epoch,
          description: "SMSG_NEW_WORLD, SMSG_TRANSFER_ABORTED or SMSG_AREA_TRIGGER_MESSAGE (map transfer verdict)",
        },
      );
    } catch (err) {
      if (!(err instanceof EventTimeoutError)) throw err;
      const pending = this.state.self.transfer?.value;
      if (pending !== undefined) {
        return {
          ok: false,
          status: "waiting",
          toMap: pending.toMap,
          hint:
            `the server announced a transfer to map ${pending.toMap} but no SMSG_NEW_WORLD arrived within ` +
            `${timeout}ms. The teleport is still pending server-side; call waitForTransfer() again.`,
        };
      }
      return {
        ok: false,
        status: "no_transfer",
        hint:
          `no map transfer was announced within ${timeout}ms. The character did not enter a portal; ` +
          `check state.self.position and move onto the portal (an areatrigger fires on entry).`,
      };
    }
    if (isEvent(event, "SMSG_AREA_TRIGGER_MESSAGE")) {
      const text = (event.data as AreaTriggerMessageData).text;
      return { ok: false, status: "refused", text, seq: event.seq, ts: event.ts, hint: areaTriggerRefusalHint([text]) };
    }
    if (isEvent(event, "SMSG_TRANSFER_ABORTED")) {
      const d = event.data as TransferAbortedData;
      return {
        ok: false,
        status: "aborted",
        toMap: d.map,
        reason: d.reason,
        seq: event.seq,
        ts: event.ts,
        hint: `the server refused the transfer to map ${d.map} (TransferAbortReason ${d.reason}); the character stays where it was.`,
      };
    }
    const d = event.data as NewWorldData;
    const to: WorldPosition = { map: d.map, x: d.x, y: d.y, z: d.z, o: d.o };
    if (options.expectMap !== undefined && d.map !== options.expectMap) {
      return {
        ok: false,
        status: "wrong_map",
        expected: options.expectMap,
        actual: d.map,
        to,
        seq: event.seq,
        ts: event.ts,
        hint: `the transfer landed on map ${d.map}, not the expected ${options.expectMap}; state.self.position reflects map ${d.map}.`,
      };
    }
    // `SMSG_NEW_WORLD` carries the map's id only, so it leaves `state.self.map`
    // unset until the module's WB_AREA names the new map a tick later. The
    // verdict waits for it, so a caller reading the map on return finds it
    // (the 2026-10-20 party: a TypeError 3ms ahead of the WB_AREA). A module
    // that never names the map costs the bound, never the verdict.
    await this.waitForState(() => (this.state.self.map?.value.id === d.map ? true : undefined), TRANSFER_MAP_NAME_MS).catch(
      (err: unknown) => {
        if (!(err instanceof EventTimeoutError)) throw err;
      },
    );
    return { ok: true, status: "transferred", to, seq: event.seq, ts: event.ts };
  }

  /**
   * Wait until an object in view satisfies `predicate`.
   *
   * Reads the state cache, not the raw stream: what puts an object in view is
   * a whole `SMSG_UPDATE_OBJECT` fold plus, usually, a later query response
   * that gives it a name — no single event answers "is there a named creature
   * nearby". The cache is updated before waiters run, so re-checking it on
   * every event is exact.
   *
   * Returns the live cache entry (as every `state` query does); take
   * `state.snapshot()` if you need it frozen.
   */
  async waitForNearby(
    predicate: (obj: NearbyObject) => boolean,
    options: WaitForNearbyOptions = {},
  ): Promise<NearbyObject> {
    const scan = (): NearbyObject | undefined => {
      for (const obj of this.state.nearby.values()) {
        try {
          if (predicate(obj)) return obj;
        } catch {
          /* a throwing predicate is not a match */
        }
      }
      return undefined;
    };
    const already = scan();
    if (already) return already;

    let hit: NearbyObject | undefined;
    await this.waitEvent(
      () => {
        hit = scan();
        return hit !== undefined;
      },
      // The buffer is not re-scanned: those events are already folded into the
      // cache, and `scan()` above has just looked at the result.
      {
        timeout: options.timeout ?? 10_000,
        includeBuffered: false,
        description: "a nearby object matching the waitForNearby predicate",
      },
    );
    // `waitFor` only resolves when `scan()` found something.
    return hit as NearbyObject;
  }

  /**
   * The ranged auto-attack for what the ranged slot holds (`RANGED_ATTACKS`),
   * or the refusal that says why there is none: an empty slot, an item the
   * server has not described yet, one that is not a ranged weapon, an attack
   * not in the spellbook, or a bow, gun or crossbow with no ammunition set
   * (`ammoId` 0: the core's `SPELL_FAILED_NO_AMMO`, which an auto-repeat
   * meets in silence). Read from the cache alone.
   */
  private rangedAttackFor(): RangedAttack | { readonly refusal: string } {
    const worn = this.state.inventory.find((i) => i.slot === RANGED_SLOT);
    if (worn === undefined) {
      return {
        refusal:
          "nothing is in your ranged slot (worn slot 17), so there is nothing to shoot with; nothing was sent. " +
          "Equip a bow, gun, crossbow, wand or thrown weapon, or fight without range.",
      };
    }
    const info = worn.itemId === undefined ? undefined : this.state.items.get(worn.itemId)?.value;
    const label = info?.name ?? `item ${worn.itemId ?? worn.guid}`;
    if (info === undefined || info.class === undefined || info.subClass === undefined) {
      return {
        refusal: `the server has not yet described the ${label} in your ranged slot, so which attack it fires is not known; nothing was sent. Try again in a moment.`,
      };
    }
    const weapon = info.class === 2 ? RANGED_ATTACKS.get(info.subClass) : undefined;
    if (weapon === undefined) {
      return { refusal: `${label} in your ranged slot is not a bow, gun, crossbow, wand or thrown weapon, and has no attack; nothing was sent.` };
    }
    const named = weapon.attacks.map((a) => `${a.name} (spell ${a.spellId})`).join(" or ");
    const attack = this.state.spells().length === 0 ? weapon.attacks[0] : weapon.attacks.find((a) => this.state.bookSpell(a.spellId) !== undefined);
    if (attack === undefined) {
      return {
        refusal: `your ${label} (a ${weapon.kind}) fires with ${named}, which is not in your spellbook (state.spells()); nothing was sent.`,
      };
    }
    if (weapon.ammo && this.state.self.fields.get("ammoId")?.value === 0) {
      return {
        refusal:
          `your ${label} (a ${weapon.kind}) needs ammunition and none is set (state.self.fields ammoId 0), and the server fires no shot ` +
          `without it; nothing was sent. sdk.raw("CMSG_SET_AMMO", [{ u32: itemId }]) with arrows or bullets you carry sets it.`,
      };
    }
    return attack;
  }

  /**
   * Fight a target until it (or we) drops.
   *
   * It only auto-attacks (melee, or with `range` the ranged auto-attack) and
   * casts nothing else: `castSpell` from your own code runs alongside it
   * while it fights.
   *
   * Owns the whole melee loop, because every part of it turned out to be
   * load-bearing on live runs:
   *
   *   - **facing**. A synthesized character never auto-faces the way a client
   *     does, and the server drops a swing that is not facing its victim. So
   *     the target is faced before the first swing and re-faced every
   *     `refaceIntervalMs` — through `faceQuietly`, because the module refuses
   *     a `face` while a move is running and a fight must not end over that.
   *   - **re-approach**. Creatures wander and get knocked around; if the
   *     target drifts beyond `meleeRange` the loop walks back in and swings
   *     again.
   *   - **approach**. The first swing is issued from melee range, not from
   *     wherever the character happened to be standing: a `killTarget` on
   *     something 50 yards off used to spend its whole timeout out of reach and
   *     land zero swings.
   *   - **death**. Ours ends the fight immediately (`player_died`); theirs is
   *     read off the observed health reaching zero.
   *   - **staying armed**. One `CMSG_ATTACKSWING` makes the server swing until
   *     it is cancelled; movement does not cancel it, and only `attack_stop`,
   *     a death, losing the target or re-targeting does. So `attack_stop` is
   *     sent only when the fight actually ended (`killed`, `player_died`,
   *     `aborted_low_health`) or when `disengage: true` was asked for.
   *     `timeout` and `lost` leave the character swinging — disarming a
   *     half-fought mob is how a character dies — and `attacking`/`detail` say
   *     so. If the helper throws, the character is likewise left as it was.
   *   - **re-arming**. If the server reports our auto-attack stopped
   *     (`SMSG_ATTACKSTOP`, not because we died) while the target is still
   *     alive and still ours, the loop swings again, rate-limited and capped.
   *
   * The default `timeout` (25000 = 25s) is deliberately under the runner's 30s snippet
   * cap so an in-snippet call returns its verdict rather than being abandoned
   * mid-fight; a longer fight belongs in a background routine. The walks draw on
   * the same deadline as the fight. An approach walk that outlasts it — before
   * the first swing or after it — is folded into `detail`, with how far it got,
   * and reported as `timeout` rather than thrown, so the outcome stays a value.
   * `reached` says whether melee range was ever reached and `distance` how far
   * the target was at the end; a `timeout` that never reached it leads `detail`
   * with "never reached melee range" rather than describing a fight.
   *
   * With `range` (`KillTargetOptions.range`) the same loop fights from a
   * distance: the approach stops within `range`, the ranged auto-attack is
   * cast once there through the ordinary `castSpell` path (the server keeps
   * firing it, and drops a repeat of it while it runs), and Shoot and Throw
   * are cast again after every walk, since moving stops them and not Auto
   * Shot. A spell of your own stops Shoot and Throw too (not Auto Shot), so
   * no re-cast is sent while one is casting or channeling, which it would
   * otherwise interrupt or be refused by. Inside melee reach of any attack
   * but a wand's it swings in melee instead, and shoots again beyond it.
   * `reached` then means within `range`, and leaving disarmed cancels the
   * auto-repeat (`CMSG_CANCEL_AUTO_REPEAT_SPELL`, what the client sends),
   * with `attack_stop` too when it was swinging.
   *
   * Returns a value for every game outcome and throws only for a refused
   * request. The caller is expected to loot afterwards: `killTarget` does not,
   * because a fight and a corpse are two decisions.
   */
  async killTarget(target: GuidOrUnit, options: KillTargetOptions = {}): Promise<WithResolved<KillResult>> {
    return this.byName(target, "killTarget(guid)", async (raw) => {
      // Canonicalised ("007" -> "7"), because it is used as the nearby-cache map
      // key and the cache's own keys are canonical (guidSchema round-trips every
      // wire guid). A raw string that does not parse names nothing and would
      // otherwise earn an instant, false "lost" — reject it before any opcode.
      let id: string;
      try {
        id = guidKey(raw);
      } catch {
        throw new TypeError(
          `killTarget(guid) got ${JSON.stringify(raw)}, which is not a decimal guid string — ` +
            `pass unit.guid exactly as state.nearbyUnits() or state.closest(...) gave it`,
        );
      }
      const key = id;
      // Dead, as a corpse or a released ghost: neither can fight, and nothing
      // the loop would send changes that. Answered before any opcode.
      const ghost = this.state.self.ghost?.value === true;
      if (ghost || this.isCorpse()) {
        const hint = ghost
          ? "you are a ghost and cannot attack; nothing was sent. Get back to life first (reclaimCorpse, or a Spirit Healer)."
          : "you are dead and cannot attack; nothing was sent. sdk.repop() releases your spirit.";
        this.noteActionHint("killTarget", "dead", hint, undefined, BY_DEATH);
        const self = this.state.self.position?.value;
        const obj = this.state.nearby.get(key);
        const at = obj === undefined ? undefined : pointOf(obj)?.value;
        const h = this.state.self.health?.value;
        return {
          ok: false,
          status: "dead",
          guid: id,
          swings: 0,
          healthPct: h === undefined || h.max <= 0 ? undefined : (h.current / h.max) * 100,
          attacking: false,
          reached: false,
          distance: self === undefined || at === undefined ? undefined : Math.round(distance2d(self, at) * 10) / 10,
          detail: hint,
        };
      }
      // The ranged auto-attack `range` asks for: what the ranged slot fires,
      // or why nothing does, answered before any opcode.
      let ranged: RangedAttack | undefined;
      if (options.range !== undefined) {
        const range: unknown = options.range;
        if (typeof range !== "number" || !Number.isFinite(range) || range <= 0) {
          throw new TypeError(
            `killTarget(guid, { range }) got ${JSON.stringify(range) ?? String(range)} — range is a distance in yards, e.g. { range: 30 }`,
          );
        }
        const pick = this.rangedAttackFor();
        if ("refusal" in pick) {
          this.noteActionHint("killTarget", "no_ranged_attack", pick.refusal);
          const self = this.state.self.position?.value;
          const obj = this.state.nearby.get(key);
          const at = obj === undefined ? undefined : pointOf(obj)?.value;
          const h = this.state.self.health?.value;
          return {
            ok: false,
            status: "no_ranged_attack",
            guid: id,
            swings: 0,
            healthPct: h === undefined || h.max <= 0 ? undefined : (h.current / h.max) * 100,
            attacking: false,
            reached: false,
            distance: self === undefined || at === undefined ? undefined : Math.round(distance2d(self, at) * 10) / 10,
            detail: pick.refusal,
          };
        }
        ranged = pick;
      }
      // Whether the cache has ever held the target while this fight ran: it is
      // what separates "left view alive" from "was never in view at all".
      let sawTarget = this.state.nearby.has(key);
      const refaceMs = options.refaceIntervalMs ?? 1500;
      const reapproachMs = options.reapproachIntervalMs ?? 6000;
      const meleeRange = options.meleeRange ?? 5;
      /** How near the fight is fought from: melee range, or `range`. */
      const reach = ranged === undefined ? meleeRange : (options.range as number);
      const pollMs = options.pollIntervalMs ?? 300;
      const deadline = Date.now() + (options.timeout ?? 25_000);
      const abortPct = options.abortBelowHealthPct;

      let swings = 0;
      const offSwing = this.events.on("SMSG_ATTACKERSTATEUPDATE", (e) => {
        if (isDecodeError(e.data)) return;
        if ((e.data as { attackerGuid: string }).attackerGuid === this.state.self.guid) swings++;
      });
      // A ranged fight's shots: each auto-repeat shot is its own SMSG_SPELL_GO.
      let shots = 0;
      // A ranged fight's melee: on while the target is inside melee reach of
      // an attack the server holds there (`RangedAttack.heldInMelee`).
      let meleeOn = false;
      const offShot =
        ranged === undefined
          ? () => {}
          : this.events.on("SMSG_SPELL_GO", (e) => {
              if (isDecodeError(e.data)) return;
              const d = e.data as SpellGoData;
              if (d.spellId === ranged.spellId && this.state.self.guid !== undefined && guidKey(d.casterGuid) === this.state.self.guid) shots++;
            });
      // The server cancelling our swing is observable, so react to it rather than
      // assuming the opening `attack_start` holds for the whole fight. The
      // handler only raises a flag; the loop decides, because by the time it runs
      // the cache may already know the victim is dead.
      let rearmWanted = false;
      const offStop = this.events.on("SMSG_ATTACKSTOP", (e) => {
        if (isDecodeError(e.data)) return;
        const d = e.data as { attackerGuid: string; victimGuid: string; attackerDead: boolean };
        if (d.attackerGuid !== this.state.self.guid || d.attackerDead) return;
        if (d.victimGuid !== id) return; // a re-target names the *old* victim
        rearmWanted = true;
      });

      // Where the target is now, along its spline when it is moving: never the
      // spline's destination, which for a mob chasing us is ourselves — that
      // read melee range as reached and skipped the approach, and faced us at
      // our own position.
      const aimAt = (): Point3 | undefined => {
        const obj = this.state.nearby.get(key);
        return obj === undefined ? undefined : pointOf(obj)?.value;
      };
      const selfDead = (): boolean => this.state.self.health?.value.current === 0;
      const targetDead = (): boolean => this.state.nearby.get(key)?.health?.value.current === 0;
      /** Our health as a percent of max, or undefined while it is unobserved. */
      const healthPct = (): number | undefined => {
        const h = this.state.self.health?.value;
        if (h === undefined || h.max <= 0) return undefined;
        return (h.current / h.max) * 100;
      };

      let outcome: KillResult["status"] | undefined;
      let note = "";
      // Whether we have been within melee range at any point in this call.
      let reached = false;
      /** Yards to the target now, in x/y as `meleeRange` is; records reaching it. */
      const measure = (): number | undefined => {
        const self = this.state.self.position?.value;
        const at = aimAt();
        if (self === undefined || at === undefined) return undefined;
        const yards = distance2d(self, at);
        if (yards <= reach) reached = true;
        return yards;
      };
      // How far the last walk got when it ran out the clock; cleared by a
      // walk that ends with a verdict.
      let unfinished: string | undefined;
      /**
       * Walk to the target, recording what the walk did. A walk that never
       * finishes is the clock running out, which the loop reports as `timeout` on
       * its next tick — so it is kept for `detail`, with how far it got, rather
       * than thrown out of a helper whose whole contract is a value per outcome.
       * A walk that arrives clears what an earlier one said. Given `within`
       * (a ranged fight), the walk is stopped once the target is that near,
       * as a player stops running once in range.
       */
      const walkTo = async (at: Point3, within?: number): Promise<void> => {
        const before = this.state.self.position?.value;
        let walking = true;
        let stopped = false;
        const watch =
          within === undefined
            ? Promise.resolve()
            : (async () => {
                while (walking) {
                  const yards = measure();
                  if (!stopped && yards !== undefined && yards <= within) {
                    stopped = true;
                    await this.stop().catch(() => {});
                  }
                  await sleep(pollMs);
                }
              })();
        try {
          const walk = await this.moveTo(at, { timeout: Math.max(1000, deadline - Date.now()) });
          note = walk.ok || (stopped && walk.status === "stopped") ? "" : ` (approach: ${walk.status})`;
          unfinished = undefined;
        } catch (e) {
          if (!(e instanceof EventTimeoutError)) throw e;
          note = "";
          unfinished = walkProgress(before, this.state.self.position?.value, at);
        } finally {
          walking = false;
          await watch;
        }
        measure();
      };
      /**
       * Start the ranged auto-attack, faced, through the ordinary cast path.
       * The server drops a repeat of the one already running, so a re-cast
       * only starts one that stopped. Not while a spell of the caller's is
       * casting or channeling: Shoot and Throw would interrupt a channel, and
       * any cast then is refused spell_in_progress and reported as the
       * caller's.
       */
      const shoot = async (): Promise<void> => {
        if (ranged === undefined || selfDead()) return;
        if (this.state.self.casting !== undefined || this.state.self.channeling !== undefined) return;
        const at = aimAt();
        if (at) await this.faceQuietly(at);
        await this.trackedCast(ranged.spellId, id);
      };
      const done = (status: KillResult["status"]): KillResult => {
        outcome = status;
        const armed = leavingArmed(status, options.disengage === true);
        const distance = measure();
        // A timeout that never came within melee range is an approach that did
        // not finish, not a fight that did: that leads, with how far the walk
        // got. Only when the distance is observed — unknown is not "never".
        const neverReached = status === "timeout" && !reached && distance !== undefined;
        const reachName = ranged === undefined ? "melee range" : `${reach}y of the target`;
        const walking =
          unfinished === undefined ? undefined : `${unfinished} when the timeout ran out; the character is still walking`;
        // A "lost" verdict on a guid the cache never held is not a target that
        // left view — it is a guid that named nothing observable. Say so.
        const base =
          status === "lost" && !sawTarget
            ? `target ${key} was never in view — a stale or mistyped guid, or a missed view update; ` +
              `get guids from state.nearbyUnits() or state.closest(...)`
            : neverReached
              ? `never reached ${reachName}${walking === undefined ? "" : `: ${walking}`}`
              : KILL_DETAIL[status];
        const approach = walking !== undefined && !neverReached ? ` (approach never finished: ${walking})` : "";
        // At a timeout: who is fighting you, and how you stand.
        let pressed = "";
        if (status === "timeout") {
          const on = this.state.self.guid === undefined ? undefined : creaturesNear(this.state, undefined, 0, this.state.self.guid);
          const pct = healthPct();
          pressed =
            (on === undefined ? "; nothing in view targets you" : `; targeting you: ${on}`) +
            (pct === undefined ? "" : `; your health ${Math.round(pct)}%`);
        }
        const facts: KillResultFacts = {
          guid: id,
          swings,
          healthPct: healthPct(),
          attacking: armed,
          reached,
          distance: distance === undefined ? undefined : Math.round(distance * 10) / 10,
          detail:
            `${base}${approach}${note}${pressed}; ` +
            (ranged === undefined
              ? armed
                ? "still auto-attacking — call attackStop() or pass { disengage: true } to break off"
                : "auto-attack stopped"
              : `${ranged.name}, ${shots} shot(s) and ${swings} melee swing(s); ` +
                (armed
                  ? meleeOn
                    ? `still swinging in melee, ${ranged.name} waiting until the target is beyond melee reach — pass { disengage: true } to break off`
                    : `still shooting — pass { disengage: true } to break off (raw CMSG_CANCEL_AUTO_REPEAT_SPELL stops it)`
                  : `${ranged.name} stopped${meleeOn ? ", melee stopped" : ""}`)),
          ...(ranged === undefined ? {} : { attack: { spellId: ranged.spellId, name: ranged.name }, shots }),
        };
        return status === "killed"
          ? { ok: true, status, ...facts }
          : { ok: false, status, ...facts };
      };
      /** The checks every tick of either loop makes first: an outcome, or undefined to fight on. */
      const settled = (): KillResult | undefined => {
        if (targetDead()) return done("killed");
        if (selfDead()) return done("player_died");
        if (this.state.nearby.has(key)) sawTarget = true;
        else return done("lost");
        if (abortPct !== undefined) {
          const pct = healthPct();
          if (pct !== undefined && pct < abortPct) {
            note = ` (health ${pct.toFixed(0)}% below the ${abortPct}% floor)`;
            return done("aborted_low_health");
          }
        }
        measure();
        if (Date.now() > deadline) return done("timeout");
        return undefined;
      };
      /**
       * The fight with `range`: walk until within it, start the ranged
       * auto-attack, and keep it going. Every `reapproachIntervalMs` a target
       * beyond `range` is walked after; one in range with no shot since the
       * last look is shot at again (the server drops that while the attack
       * runs, and it starts one the server stopped), and after a second such
       * look walked halfway to, since the line of sight is the server's to
       * judge; a look while a spell of the caller's is casting does not count.
       * Inside melee reach of an attack the server holds or stops there (all
       * but a wand's) it swings in melee instead, and shoots again once the
       * target is beyond it (`meleeSwitch`); a re-cast there would only be
       * refused too_close.
       */
      const rangedFight = async (): Promise<KillResult> => {
        const opening = aimAt();
        const gap = measure();
        if (opening && gap !== undefined && gap > reach) await walkTo(opening, reach);
        // The client cancels a running auto-repeat before one at a new target;
        // the server would drop this cast while another of the same spell runs.
        await this.raw("CMSG_CANCEL_AUTO_REPEAT_SPELL");
        /** Yards to the target now, in x/y, or undefined while unobserved. */
        const yardsNow = (): number | undefined => {
          const pos = this.state.self.position?.value;
          const at = aimAt();
          return pos === undefined || at === undefined ? undefined : distance2d(pos, at);
        };
        // Whether the attack has been cast at all: Auto Shot, once cast, only
        // holds in melee and resumes by itself; Shoot and Throw are stopped.
        let started = false;
        const fire = async (): Promise<void> => {
          await shoot();
          started = true;
        };
        /**
         * Melee reach of an attack the server holds there: swing instead, as
         * a client's auto-attack carries on while Auto Shot waits; beyond it
         * again (a yard of slack against flapping), stop swinging and shoot.
         */
        const meleeSwitch = async (): Promise<void> => {
          if (ranged === undefined || !ranged.heldInMelee) return;
          const yards = yardsNow();
          if (yards === undefined) return;
          if (!meleeOn && yards <= meleeRange) {
            meleeOn = true;
            const at = aimAt();
            if (at) await this.faceQuietly(at);
            await this.swing(id);
          } else if (meleeOn && yards > meleeRange + 1) {
            meleeOn = false;
            await this.attackStop();
            if (!started || ranged.spellId !== AUTO_SHOT.spellId) await fire();
          }
        };
        const opened = yardsNow();
        if (ranged !== undefined && ranged.heldInMelee && opened !== undefined && opened <= meleeRange) await meleeSwitch();
        else await fire();
        let refaceAt = Date.now() + refaceMs;
        let reapproachAt = Date.now() + reapproachMs;
        let shotsSeen = shots;
        let quiet = 0;
        let rearms = 0;
        let rearmNotBefore = 0;
        for (;;) {
          this.throwIfAborted("killTarget's fight loop");
          const end = settled();
          if (end !== undefined) return end;
          await meleeSwitch();
          const at = aimAt();
          const now = Date.now();
          if (rearmWanted) {
            rearmWanted = false;
            // The server stopped the swing while we meant to be swinging: as
            // the melee loop re-arms, rate-limited and capped.
            if (meleeOn && rearms < REARM_CAP && now >= rearmNotBefore && !targetDead()) {
              rearms++;
              rearmNotBefore = now + REARM_MIN_INTERVAL_MS;
              if (at) await this.faceQuietly(at);
              await this.swing(id);
            }
          }
          if (at && now >= refaceAt) {
            refaceAt = now + refaceMs;
            await this.faceQuietly(at);
          }
          if (at && now >= reapproachAt) {
            reapproachAt = now + reapproachMs;
            const pos = this.state.self.position?.value;
            const yards = pos === undefined ? undefined : distance2d(pos, at);
            if (yards !== undefined && yards > reach) {
              quiet = 0;
              await walkTo(at, reach);
              // Moving stops Shoot and Throw; Auto Shot only holds.
              if (ranged?.spellId !== AUTO_SHOT.spellId || !started) await fire();
            } else if (
              !meleeOn &&
              yards !== undefined &&
              yards > meleeRange &&
              shots === shotsSeen &&
              this.state.self.casting === undefined &&
              this.state.self.channeling === undefined
            ) {
              quiet++;
              if (quiet >= 2) {
                quiet = 0;
                await walkTo(at, Math.max(meleeRange, yards / 2));
              }
              await fire();
            } else quiet = 0;
            shotsSeen = shots;
          }
          await sleep(pollMs);
        }
      };

      try {
        await this.setTarget(id);
        if (ranged !== undefined) return await rangedFight();
        // Close the distance before the first swing, so it is a swing and not a
        // 25-second stare. A walk that runs out the clock is an answer too.
        const opening = aimAt();
        const gap = measure();
        if (opening && gap !== undefined && gap > meleeRange) await walkTo(opening);
        const facing = aimAt();
        if (facing) await this.faceQuietly(facing);
        await this.swing(id);

        let refaceAt = Date.now() + refaceMs;
        let reapproachAt = Date.now() + reapproachMs;
        let rearms = 0;
        let rearmNotBefore = 0;
        for (;;) {
          this.throwIfAborted("killTarget's fight loop");
          const end = settled();
          if (end !== undefined) return end;

          const at = aimAt();
          const now = Date.now();
          if (rearmWanted) {
            rearmWanted = false;
            // Re-checked here, not in the handler: an ATTACKSTOP for a victim
            // that is about to be reported dead must not re-arm into a corpse.
            if (rearms < REARM_CAP && now >= rearmNotBefore && !targetDead()) {
              rearms++;
              rearmNotBefore = now + REARM_MIN_INTERVAL_MS;
              if (at) await this.faceQuietly(at);
              await this.swing(id);
            }
          }
          if (at && now >= refaceAt) {
            refaceAt = now + refaceMs;
            await this.faceQuietly(at);
          }
          if (at && now >= reapproachAt) {
            reapproachAt = now + reapproachMs;
            const pos = this.state.self.position?.value;
            if (pos && distance2d(pos, at) > meleeRange) {
              await walkTo(at);
              const after = aimAt();
              if (after) await this.faceQuietly(after);
              await this.swing(id);
            }
          }
          await sleep(pollMs);
        }
      } finally {
        offSwing();
        offStop();
        offShot();
        // Only disarm when the fight is over, or when the caller asked. Anything
        // else — including an exception on the way out — leaves the server
        // swinging, because a disarmed character in a live fight dies.
        if (!leavingArmed(outcome, options.disengage === true)) {
          // A ranged fight is the auto-repeat, which attack_stop does not end;
          // left running on a dead target it would also swallow the next one.
          if (ranged === undefined) await this.attackStop().catch(() => {});
          else {
            await this.raw("CMSG_CANCEL_AUTO_REPEAT_SPELL").catch(() => {});
            if (meleeOn) await this.attackStop().catch(() => {});
          }
        }
      }
    });
  }

  /**
   * Empty a corpse and wait until the window is closed again.
   *
   * `loot_all` is the module replaying the client's auto-loot sequence:
   * the window that says what was there, the release that says it
   * is finished — and, between them, one `SMSG_ITEM_PUSH_RESULT` per item that
   * actually entered a bag. The pushes, not the window, decide the result:
   * a window is an offer, and calling an offer "looted" made a broken replay
   * invisible for a whole run (morning-opus-1; the forbidden silent-wrong outcome).
   * A corpse with nothing on it releases without ever opening a window, which
   * is `{ ok: false, status: "empty" }` — an answer, not a failure. Silence is
   * neither, so it still throws `EventTimeoutError`.
   *
   * A chest-type game object is emptied the same way but opened differently:
   * the server drops `CMSG_LOOT` on a game object guid and ignores
   * `CMSG_GAMEOBJ_USE` on a chest, so the window has to be earned by casting
   * the lock's Opening spell at it, as a client does (`CHEST_OPEN_SPELLS`).
   * Once the window is open the auto-loot sequence is the client's own:
   * `CMSG_AUTOSTORE_LOOT_ITEM` per storable slot, `CMSG_LOOT_MONEY` if there
   * is gold, `CMSG_LOOT_RELEASE`. A chest no open-hand spell fits is
   * `{ ok: false, status: "not_opened", reason, hint }`. Seen in two runs
   * (opus-low a11/a12, sonnet-low a2, Coldridge Valley, 2026-08-29) as an
   * `interact` that acked and a `lootCorpse` that timed out.
   *
   * A loot the server refuses — too far, not ours, someone else on it — is
   * answered with `SMSG_LOOT_RESPONSE` in its error form, not a window, and
   * no release ever follows; that settles at once as
   * `{ ok: false, status: "refused", reason, error, hint }` for a corpse and
   * a chest alike.
   */
  async lootCorpse(target: GuidOrUnit, options: LootOptions = {}): Promise<WithResolved<LootResult>> {
    return this.byName(target, "lootCorpse(guid)", async (id) => {
      const timeout = options.timeout ?? 10_000;
      const sinceSeq = this.events.recent(1)[0]?.seq;
      // Collected live from before the action goes out, so a push can never slip
      // between the window arriving and a listener being registered.
      const stored: StoredLootItem[] = [];
      const offPush = this.events.on("SMSG_ITEM_PUSH_RESULT", (e: StreamEvent) => {
        if (isDecodeError(e.data) || (sinceSeq !== undefined && e.seq <= sinceSeq)) return;
        const d = e.data as ItemPushResultData;
        if (d.looted) stored.push({ itemId: d.itemId, count: d.count });
      });
      // The server's word on a slot it could not store (bags full, a unique
      // item already held), for `none_stored` to say.
      const refusals: number[] = [];
      const offRefusal = this.events.on("SMSG_INVENTORY_CHANGE_FAILURE", (e: StreamEvent) => {
        if (isDecodeError(e.data) || (sinceSeq !== undefined && e.seq <= sinceSeq)) return;
        const d = e.data as InventoryChangeFailureData;
        if (d.result !== 0) refusals.push(d.result);
      });
      try {
        const chest = this.isChest(id);
        let first: StreamEvent;
        // A window already open on it (a rogue's Pick Lock, a key used by
        // hand, a skinned corpse, a landed fish, a disenchanted item) is
        // emptied as it stands, nothing cast and no `CMSG_LOOT` sent.
        const gather = this.gatherSkillOf(id);
        const openEvent = await this.openedWindow(id, sinceSeq, timeout);
        if (openEvent !== undefined && "failed" in openEvent) {
          return { ok: false, status: "not_opened", gold: 0, items: [], reason: openEvent.failed, hint: openEvent.hint };
        }
        const byHand = openEvent !== undefined || chest;
        if (openEvent !== undefined) {
          first = openEvent;
        } else if (gather !== undefined) {
          const got = await this.gatherNode(id, gather, sinceSeq, timeout);
          if ("empty" in got) return { ok: false, status: "empty", gold: 0, items: [] };
          if ("failed" in got) {
            this.noteActionHint("lootCorpse", "not_opened", got.hint);
            return { ok: false, status: "not_opened", gold: 0, items: [], ...(got.failed === undefined ? {} : { reason: got.failed }), hint: got.hint };
          }
          first = got.window;
        } else if (chest) {
          const opened = await this.openChest(id, sinceSeq, timeout);
          if ("locked" in opened) {
            const hint = lockedHint(this.state, id, opened.locked);
            this.noteActionHint("lootCorpse", "locked", hint);
            return { ok: false, status: "locked", gold: 0, items: [], ...opened.locked, hint };
          }
          if ("keyRefused" in opened) {
            // The key's use refused (moving, too far): said as useItem says it.
            const k = opened.keyRefused as Extract<UseItemResult, { ok: false; status: "cast_failed" | "refused" }>;
            return { ok: false, status: "not_opened", gold: 0, items: [], reason: k.result, hint: k.hint };
          }
          if ("refused" in opened) {
            return {
              ok: false,
              status: "not_opened",
              gold: 0,
              items: [],
              reason: opened.refused,
              hint:
                opened.refused === SPELL_FAILED_BAD_TARGETS
                  ? `the server refused every open-hand Opening spell (${CHEST_OPEN_SPELLS.join(", ")}) on this chest: ` +
                    "its lock wants something else (a key item, lockpicking, or a gathering skill)"
                  : `the Opening cast was refused with SpellCastResult ${opened.refused}: stand still within reach of the chest and retry`,
            };
          }
          first = opened.window;
        } else {
          await this.lootAll(id);
          try {
            first = await this.waitEvent(
              (e) =>
                (isEvent(e, "SMSG_LOOT_RESPONSE") || isEvent(e, "SMSG_LOOT_RELEASE_RESPONSE")) &&
                !isDecodeError(e.data) &&
                (sinceSeq === undefined || e.seq > sinceSeq),
              { timeout, description: "the loot window (SMSG_LOOT_RESPONSE or SMSG_LOOT_RELEASE_RESPONSE)" },
            );
          } catch (e) {
            // Silence, still thrown: but said with what the cache shows of
            // the corpse now, as a questgiver's silence names its distance.
            if (!(e instanceof EventTimeoutError)) throw e;
            throw withDistance(
              new EventTimeoutError(e.timeoutMs, `${e.waitingFor ?? "the loot window"}: the server sent neither; ${lootSilenceNote(this.state, id)}`),
              distanceToUnit(this.state, id),
            );
          }
        }
        if (first.opcode === "SMSG_LOOT_RELEASE_RESPONSE") {
          return { ok: false, status: "empty", gold: 0, items: [] };
        }
        const response = first.data as LootResponseData;
        if (isLootError(response)) {
          // The refusal form: no window opened and no release will follow, so
          // waiting on would only time out (gemini-4-argon e90, turns 115–119:
          // five turns chasing a "stuck" window the server had refused).
          const error = lootErrorName(response.error);
          return {
            ok: false,
            status: "refused",
            gold: 0,
            items: [],
            reason: response.error,
            error,
            hint: LOOT_REFUSED_HINTS[error],
          };
        }
        // The module's auto-loot replay rides on `loot_all`, which a chest
        // never goes through; the client's sequence is sent from here.
        const out = await this.emptyLootWindow(first, response, stored, timeout, byHand ? id : undefined, refusals);
        if (out.status === "none_stored") this.noteActionHint("lootCorpse", "none_stored", out.hint);
        return out;
      } finally {
        offPush();
        offRefusal();
      }
    });
  }

  /**
   * The tail of a loot once its window is open: wait for the release, count
   * the bag pushes `stored` collects (its listener registered before the
   * window was asked for), and answer `looted` or `none_stored`. With
   * `releaseGuid` the client's auto-loot sequence is sent from here —
   * `CMSG_AUTOSTORE_LOOT_ITEM` per storable slot, `CMSG_LOOT_MONEY` if there
   * is gold, `CMSG_LOOT_RELEASE` — for a window `loot_all` did not open (a
   * chest, an item opened by `useItem`); without it the module's replay is
   * already doing it.
   */
  private async emptyLootWindow(
    first: StreamEvent,
    window: LootWindowData,
    stored: StoredLootItem[],
    timeout: number,
    releaseGuid: string | undefined,
    /** Inventory refusals seen since the loot was asked for, still being collected (`noneStoredHint`). */
    refusals: readonly number[] = [],
  ): Promise<Extract<LootResult, { status: "looted" | "none_stored" }>> {
    // What the replay will try to store: slots free to loot (0, ALLOW_LOOT)
    // or owned outright (4, OWNER — every slot of a solo loot). Group-only
    // slot types are shown but never auto-stored.
    const expected = window.items.filter(isStorableSlot).length;
    if (releaseGuid !== undefined) {
      for (const item of window.items.filter(isStorableSlot)) await this.lootItem(item.slot);
      if (window.gold > 0) await this.lootMoney();
      await this.lootRelease(releaseGuid);
    }
    const release = await this.waitEvent((e) => isEvent(e, "SMSG_LOOT_RELEASE_RESPONSE"), {
      timeout,
      sinceSeq: first.seq + 1,
      includeBuffered: true,
      description: "the loot window closing (SMSG_LOOT_RELEASE_RESPONSE)",
    });
    // The pushes usually precede the release, but the ordering is not
    // contractual; give stragglers a short grace rather than under-reporting.
    const deadline = Date.now() + Math.min(timeout, LOOT_PUSH_GRACE_MS);
    let graceSince = release.seq + 1;
    while (stored.length < expected && Date.now() < deadline) {
      try {
        const push = await this.waitEvent(
          (e) => isEvent(e, "SMSG_ITEM_PUSH_RESULT") && !isDecodeError(e.data),
          { timeout: Math.max(1, deadline - Date.now()), sinceSeq: graceSince },
        );
        graceSince = push.seq + 1; // the caller's on() listener already recorded it
      } catch {
        break; // grace expired: report what was confirmed, nothing more
      }
    }
    // A slot up for a group roll is shown and never stored: the roll is
    // the way to it, so the answer says one is open and how to vote.
    const rolling = window.items.filter((i) => i.slotType === LOOT_SLOT_ROLL_ONGOING);
    const now = this.state.lastTs;
    const frames = this.state.pendingRolls(now).filter((r) => rolling.some((i) => i.slot === r.slot && i.itemId === r.itemId));
    const roll = frames.length > 0 ? { hint: openRollsHint(frames, now) } : {};
    if (expected > 0 && stored.length === 0) {
      // Why nothing was stored, then any roll still open on another slot.
      const why = noneStoredHint(expected, refusals);
      const hint = roll.hint === undefined ? why : `${why}. ${roll.hint}`;
      return { ok: false, status: "none_stored", gold: window.gold, items: [], window: window.items, hint };
    }
    return { ok: true, status: "looted", gold: window.gold, items: stored, window: window.items, ...roll };
  }

  /**
   * Take a quest from an NPC and confirm it landed in the quest log.
   *
   * Three shapes of "here are my quests" have to be accepted (`questOffer`):
   * a gossip-flagged questgiver answers `quest_list` with an
   * `SMSG_GOSSIP_MESSAGE` carrying the quests rather than an
   * `SMSG_QUESTGIVER_QUEST_LIST`, and one with a single quest answers with
   * that quest's own window. And the log is checked *first*, because a
   * turn-in chain may already have added the quest for us. A success carries
   * the quest's objective areas (`areas`), asked as a client asks after an
   * accept.
   */
  async acceptQuestFrom(
    npcGuid: GuidOrUnit,
    questId: number,
    options: QuestOptions = {},
  ): Promise<WithResolved<QuestAcceptResult>> {
    const timeout = options.timeout ?? 10_000;
    return this.byName(npcGuid, "acceptQuestFrom(npcGuid, questId)", async (npc) =>
      this.withQuestAreas(await this.acceptQuestOnce(npc, questId, timeout), timeout),
    );
  }

  /**
   * A successful accept with the quest's objective areas, asked as a client
   * asks for a quest that enters its log. The accept stands whatever the
   * query does: an answer that does not come back within `ACCEPT_AREAS_MS`
   * (or the caller's timeout, if shorter) leaves `areas` off and says how to
   * ask again.
   */
  private async withQuestAreas(result: QuestAcceptResult, timeout: number): Promise<QuestAcceptResult> {
    if (!result.ok) return result;
    try {
      const [answered] = await this.askQuestAreas([result.questId], Math.min(timeout, ACCEPT_AREAS_MS));
      return { ...result, areas: answered?.pois ?? [] };
    } catch {
      return { ...result, hint: acceptAreasHint(result.questId) };
    }
  }

  /** `acceptQuestFrom` without the objective areas: the accept itself. */
  private async acceptQuestOnce(npc: string, questId: number, timeout: number): Promise<QuestAcceptResult> {
    const inLog = this.state.quest(questId);
    if (inLog) {
      return { ok: true, status: "already_in_log", questId, quest: inLog, title: undefined };
    }

    let wanted: QuestOfferRow | undefined;
    const carried = this.state.bag().items.find((i) => i.guid === npc);
    if (carried !== undefined) {
      // A quest-start item is its own questgiver: there is no quest list to
      // ask it for (CMSG_QUESTGIVER_HELLO on an item guid is dropped), so the
      // offer is the details the server sends for the query — the same
      // packet useItem waits for.
      const answer = await this.questDetailsFrom(npc, questId, timeout, carried);
      if (answer.offer === undefined) {
        const hint = questInvalidHint(questId, answer.refused);
        this.noteActionHint("acceptQuestFrom", "refused", hint);
        return { ok: false, status: "refused", questId, reason: answer.refused, hint };
      }
      const offer = answer.offer;
      wanted = { questId: offer.questId, title: offer.title, icon: 0, level: 0 };
    } else {
      const offered = await this.questOffer(npc, timeout);
      if ("nothing" in offered) {
        this.noteActionHint("acceptQuestFrom", "nothing_on_offer", offered.hint);
        return { ok: false, status: "nothing_on_offer", questId, offered: [], hint: offered.hint };
      }
      if ("tooFar" in offered) {
        this.noteActionHint("acceptQuestFrom", "too_far", offered.hint);
        return { ok: false, status: "too_far", questId, distance: offered.tooFar, hint: offered.hint };
      }
      wanted = offered.quests.find((q) => q.questId === questId);
      if (!wanted) {
        const landed = await this.questTakenByItsOwnOffer(npc, questId, timeout);
        if (landed !== undefined) {
          return { ok: true, status: "already_in_log", questId, quest: landed.quest, title: landed.title };
        }
        return { ok: false, status: "not_offered", questId, offered: offered.quests };
      }
      // An auto-accept quest offered on its own is added to the log by the
      // hello itself; there is nothing left to accept.
      const added = this.state.quest(questId);
      if (added !== undefined) return { ok: true, status: "accepted", questId, quest: added, title: wanted.title };
    }

    // Raced against the quest landing in the log: a quest that gives an item
    // on accept is refused with SMSG_INVENTORY_CHANGE_FAILURE when the item
    // does not fit, and the quest is never added — the same answer
    // turnInQuest reads for a reward that does not fit. A full log is
    // refused with the bodiless SMSG_QUESTLOG_FULL, likewise adding nothing.
    // Only a refusal after this accept counts: an auto-accept hello on a
    // full log sends one of its own before it.
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.questAccept(npc, questId);
    let quest = this.state.quest(questId);
    let refused: InventoryChangeFailureData | undefined;
    let logFull = false;
    let invalid: QuestGiverQuestInvalidData | undefined;
    if (quest === undefined) {
      await this.waitEvent(
        (e) => {
          quest = this.state.quest(questId);
          if (quest !== undefined) return true;
          if (sinceSeq !== undefined && e.seq <= sinceSeq) return false;
          if (isEvent(e, "SMSG_QUESTLOG_FULL")) {
            logFull = true;
            return true;
          }
          if (isEvent(e, "SMSG_QUESTGIVER_QUEST_INVALID") && !isDecodeError(e.data)) {
            invalid = e.data as QuestGiverQuestInvalidData;
            return true;
          }
          if (isEvent(e, "SMSG_INVENTORY_CHANGE_FAILURE") && !isDecodeError(e.data)) {
            refused = e.data as InventoryChangeFailureData;
            return true;
          }
          return false;
        },
        {
          timeout,
          ...(sinceSeq === undefined ? {} : { sinceSeq: sinceSeq + 1 }),
          description:
            `quest ${questId} to appear in the quest log after accept ` +
            `(or SMSG_INVENTORY_CHANGE_FAILURE, SMSG_QUESTLOG_FULL or SMSG_QUESTGIVER_QUEST_INVALID)`,
        },
      );
    }
    if (quest === undefined && invalid !== undefined) {
      const hint = questInvalidHint(questId, invalid.reason);
      this.noteActionHint("acceptQuestFrom", "refused", hint);
      return { ok: false, status: "refused", questId, reason: invalid.reason, hint };
    }
    if (quest === undefined && logFull) {
      this.noteActionHint("acceptQuestFrom", "quest_log_full", QUEST_LOG_FULL_HINT);
      return { ok: false, status: "quest_log_full", questId, hint: QUEST_LOG_FULL_HINT };
    }
    if (quest === undefined && refused !== undefined) {
      const named = inventoryResultText(refused.result);
      const hint =
        `the item this quest hands over on accept could not be stored (InventoryResult ${refused.result}` +
        `${named ? `: ${named}` : ""}) — free a bag slot (sell or destroyItem), then accept again`;
      this.noteActionHint("acceptQuestFrom", "inventory_full", hint);
      return { ok: false, status: "inventory_full", questId, result: refused.result, hint };
    }
    return { ok: true, status: "accepted", questId, quest: quest as QuestLogEntry, title: wanted.title };
  }

  /**
   * Ask an NPC what quests it is offering, and return the list.
   *
   * The same `quest_list` send-and-wait `acceptQuestFrom` does — including
   * accepting every answer shape: a gossip-flagged questgiver replies with
   * `SMSG_GOSSIP_MESSAGE` carrying the quests instead of
   * `SMSG_QUESTGIVER_QUEST_LIST`, and one with a single quest replies with
   * that quest's window, reported as a one-row list — with none of the
   * accepting. Models kept
   * rebuilding exactly this by hand over `questList` plus event scraping and
   * getting confused by their own nulls.
   *
   * An empty `quests` is an answer: the NPC has nothing for this character
   * right now. Silence is not, so it still throws `EventTimeoutError`.
   */
  async questsAvailableFrom(
    npcGuid: GuidOrUnit,
    options: QuestOptions = {},
  ): Promise<WithResolved<QuestsAvailableResult>> {
    return this.byName(npcGuid, "questsAvailableFrom(npcGuid)", async (npc) => {
      const offered = await this.questOffer(npc, options.timeout ?? 10_000);
      if ("nothing" in offered) {
        this.noteActionHint("questsAvailableFrom", "nothing_on_offer", offered.hint);
        return { ok: false, status: "nothing_on_offer", quests: [], hint: offered.hint };
      }
      if ("tooFar" in offered) {
        this.noteActionHint("questsAvailableFrom", "too_far", offered.hint);
        return { ok: false, status: "too_far", quests: [], distance: offered.tooFar, hint: offered.hint };
      }
      return { ok: true, quests: offered.quests };
    });
  }

  /**
   * Ask a trainer what it teaches.
   *
   * Two derived fields per row, because both are questions a caller always has
   * and neither is on the wire: `learnable` is the server's own green/red/gray
   * state reduced to the one bit that matters, and `affordable` compares the
   * cost against *observed* money — `undefined` while money is unobserved, not
   * guessed. The two are independent: the server's state says nothing about
   * money, so a green spell can still fail to buy.
   *
   * The core's handler returns silently when the NPC is out of interaction
   * range, is not a trainer, or trains another class, so nothing distinguishes
   * those from a slow answer: they all surface as `EventTimeoutError`. Range
   * is the one cause the client can rule in: when the cached positions put
   * the NPC beyond any NPC's reach, nothing is sent and the call answers
   * `too_far` with the distance at once.
   */
  async trainerList(npcGuid: GuidOrUnit, options: TrainerOptions = {}): Promise<WithResolved<TrainerListResult>> {
    return this.byName(npcGuid, "trainerList(npcGuid)", async (id) => {
      const far = this.outOfReach(id, "trainer");
      if (far !== undefined) {
        this.noteActionHint("trainerList", "too_far", far.hint);
        return { ok: false, status: "too_far", spells: [], distance: far.distance, hint: far.hint };
      }
      const sinceSeq = this.events.recent(1)[0]?.seq;
      await this.trainerListAsync(id);
      const event = await this.waitEvent(
        (e) =>
          isEvent(e, "SMSG_TRAINER_LIST") &&
          !isDecodeError(e.data) &&
          (e.data as TrainerListData).guid === id &&
          (sinceSeq === undefined || e.seq > sinceSeq),
        {
          timeout: options.timeout ?? 10_000,
          description:
            `the SMSG_TRAINER_LIST for ${id} — the server stays silent when the NPC is out of ` +
            `interact range (~5y), is not a trainer, or trains another class`,
        },
      );
      const data = event.data as TrainerListData;
      const money = this.state.money?.value;
      return {
        ok: true,
        trainerType: data.trainerType,
        spells: data.spells.map((s) => ({
          ...s,
          learnable: s.state === TRAINER_SPELL_STATE.learnable,
          affordable: money === undefined ? undefined : money >= s.cost,
        })),
      };
    });
  }

  /**
   * Spend a talent point and wait for the server's verdict.
   *
   * The handler answers every `CMSG_LEARN_TALENT` with `SMSG_TALENTS_INFO`,
   * so the verdict is whether that answer shows `talentId` at `rank` (0-based,
   * as on the wire). A refusal is a value, not a throw: the server says
   * nothing about *why* (no points, wrong tree tier, prerequisite missing),
   * so the hint lists what a client checks before enabling the button.
   */
  async learnTalent(talent: number | string, rank?: number | TrainerOptions, options: TrainerOptions = {}): Promise<LearnTalentResult> {
    // `learnTalent("Improved Heroic Strike", { timeout })`: an object is never
    // a rank, so it is the options — one reading, repaired rather than sent.
    if (rank !== null && typeof rank === "object") {
      options = rank;
      rank = undefined;
    }
    const resolved = this.resolveTalent(talent);
    if ("refusal" in resolved) return resolved.refusal;
    const talentId = resolved.talentId;
    // The wire rank is 0-based, so the next point is exactly how many are
    // already in this talent — the rank the client's own tooltip would buy.
    const spent = this.state.talents()?.talents.find((t) => t.talentId === talentId)?.rank;
    rank = rank ?? (spent === undefined ? 0 : spent + 1);
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.learnTalentAsync(talentId, rank);
    await this.waitEvent(
      (e) =>
        isEvent(e, "SMSG_TALENTS_INFO") &&
        !isDecodeError(e.data) &&
        !(e.data as TalentsInfoData).pet &&
        (sinceSeq === undefined || e.seq > sinceSeq),
      {
        timeout: options.timeout ?? 10_000,
        description: `the SMSG_TALENTS_INFO answering learn_talent(${talentId}, ${rank})`,
      },
    );
    const talents = this.state.talents();
    if (talents === undefined) {
      throw new Error("learnTalent: SMSG_TALENTS_INFO arrived but the state cache holds no talent state");
    }
    const row = talents.talents.find((t) => t.talentId === talentId);
    if (row !== undefined && row.rank >= rank) {
      return { ok: true, status: "learned", talentId, rank, talents };
    }
    const hint =
        `the server did not record talent ${talentId} at rank ${rank} — it needs an unspent point ` +
        `(state.talents().unspentPoints is ${talents.unspentPoints}), the previous rank first, enough ` +
        `points in that tree's earlier tiers, and any prerequisite talent; the server names no reason`;
    this.noteActionHint("learnTalent", "not_learned", hint);
    return { ok: false, status: "not_learned", talentId, rank, talents, hint };
  }

  /**
   * Which talent `learnTalent` means: an id, or a talent's name anywhere in
   * this class's tree (through the shared `resolveName`), which needs the tree
   * read once — `queryTalentTree()`. Two matches are two
   * readings, so they are refused with both named rather than picked.
   */
  private resolveTalent(talent: number | string): { talentId: number } | { refusal: LearnTalentResult } {
    if (typeof talent === "number") return { talentId: talent };
    const refuse = (status: "unknown_talent" | "ambiguous_talent" | "no_tree", hint: string) => {
      this.noteActionHint("learnTalent", status, hint);
      return { refusal: { ok: false as const, status, hint } };
    };
    const tree = this.state.talentTree();
    if (tree === undefined) {
      return refuse("no_tree", `a talent name can only be resolved against the class tree — call queryTalentTree() once first, or pass the talent id`);
    }
    const all = tree.tabs.flatMap((tab) => tab.talents.map((t) => ({ ...t, tab: tab.name })));
    const named = all.filter((t) => t.name !== undefined);
    const hit = resolveName(talent, named, (t) => t.name);
    const show = (rows: typeof named) => rows.map((t) => `${t.talentId}:${JSON.stringify(t.name ?? "?")}${t.tab === undefined ? "" : ` (${t.tab})`}`).join(", ");
    if (hit.kind === "one") return { talentId: hit.value.talentId };
    if (hit.kind === "none") {
      return refuse("unknown_talent", `no talent in your tree is named ${JSON.stringify(talent)} — state.talentTree().tabs[].talents lists them`);
    }
    return refuse("ambiguous_talent", `${JSON.stringify(talent)} matches ${hit.candidates.length} talents (${show(hit.candidates)}) — pass the exact name or the talent id`);
  }

  /**
   * Open a flight master's window and return it: `gossipHello` on the NPC,
   * then — when the master's menu has other entries too — choose its taxi
   * option (gossip icon 2, the client's own marker), and wait for
   * `SMSG_SHOWTAXINODES`. A flight master with nothing else to say sends the
   * window straight from the hello, so the select step is skipped when the
   * window arrives first. The result is what `state.lastTaxiNodes(guid)`
   * holds: the node this master stands at and the nodes this character has
   * visited (the only destinations the server will accept, and only one flight path away). Nothing here
   * is a route or a fare; the way to learn whether two nodes connect is to
   * ask (`activateTaxi`).
   *
   * The first hello at a master whose node this character has not visited
   * only discovers it: the server sends `SMSG_NEW_TAXI_PATH` and a menu cut
   * short before its taxi option (`Player::PrepareGossipMenu` returns once
   * `SendLearnNewTaxiNode` has taught the node). A player clicks the master
   * again; so does this, once, when that discovery came with the menu.
   */
  async showTaxiNodes(npcGuid: GuidOrUnit, options: TaxiOptions = {}): Promise<WithResolved<TaxiWindow>> {
    return this.byName(npcGuid, "showTaxiNodes(npcGuid)", async (id) => {
      const far = this.outOfReach(id, "flight master");
      if (far !== undefined) throw new Error(`showTaxiNodes(${id}): ${far.hint} (nothing was sent)`);
      const timeout = options.timeout ?? 10_000;
      let sinceSeq = this.events.recent(1)[0]?.seq;
      const after = (e: StreamEvent) => sinceSeq === undefined || e.seq > sinceSeq;
      const isWindow = (e: StreamEvent) =>
        isEvent(e, "SMSG_SHOWTAXINODES") && !isDecodeError(e.data) && guidKey((e.data as { guid: string }).guid) === id;
      const isMenu = (e: StreamEvent) =>
        isEvent(e, "SMSG_GOSSIP_MESSAGE") && !isDecodeError(e.data) && guidKey((e.data as GossipMessageData).guid) === id;
      for (let hello = 1; ; hello++) {
        await this.gossipHello(id);
        const first = await this.waitEvent((e) => after(e) && (isWindow(e) || isMenu(e)), {
          timeout,
          description: `the flight master's window (SMSG_SHOWTAXINODES) or menu (SMSG_GOSSIP_MESSAGE) for ${id}`,
        });
        if (!isMenu(first)) break;
        const menu = first.data as GossipMessageData;
        const taxi = menu.options.filter((o) => o.icon === 2);
        if (taxi.length === 0 && hello === 1) {
          // Only SMSG_NEW_TAXI_PATH says the node was just learned: a status
          // packet saying known also answers a plain status query.
          const from = sinceSeq;
          const discovered = this.events
            .recent()
            .some((e) => e.opcode === "SMSG_NEW_TAXI_PATH" && (from === undefined || e.seq > from) && e.seq < first.seq);
          if (discovered) {
            sinceSeq = first.seq;
            continue;
          }
        }
        if (taxi.length !== 1) {
          throw new Error(
            `showTaxiNodes(${id}): the menu that opened has ${taxi.length === 0 ? "no" : taxi.length} taxi option(s) ` +
              `(gossip icon 2) — is this NPC a flight master (state.units({ role: "flightMaster" }))? Options: ` +
              menu.options.map((o) => `${o.optionId}:${JSON.stringify(o.text)} (icon ${o.icon})`).join(", "),
          );
        }
        await this.gossipSelect(id, menu.menuId, taxi[0]!.optionId);
        await this.waitEvent((e) => e.seq > first.seq && isWindow(e), {
          timeout,
          description: `the flight master's window (SMSG_SHOWTAXINODES) for ${id} after choosing its taxi option`,
        });
        break;
      }
      const window = this.state.lastTaxiNodes(id);
      if (window === undefined) {
        throw new Error(`showTaxiNodes(${id}): SMSG_SHOWTAXINODES arrived but the state cache holds no window for it`);
      }
      return window;
    });
  }

  /**
   * Fly from the node this flight master stands at to `dest`, and read the
   * server's verdict off `SMSG_ACTIVATETAXIREPLY`.
   *
   * `dest` is a node name (case-insensitive exact, or a unique substring) or
   * a node id, resolved against the window last observed for this master
   * (`state.lastTaxiNodes(guid)`; `showTaxiNodes` opens one) — or a list of
   * them, the hops of a longer route in order, each a node this character
   * has visited. One hop is `CMSG_ACTIVATETAXI`; a list is
   * `CMSG_ACTIVATETAXIEXPRESS` with the chain the client itself names, which
   * the server flies end to end, charging each leg as it starts. The SDK
   * computes no route and knows none: which nodes a flight path joins, the
   * caller knows or learns by asking. The source node is the window's
   * `current`, exactly what a client sends. Throws (nothing dispatched) when
   * no window has been seen for the guid or a hop matches no known node or
   * more than one — every rejection lists the known nodes so the next call
   * is obvious. The refusal codes come back as values with a hint each
   * (`TAXI_REPLY_HINTS`); two known nodes no single path joins get no reply
   * at all from the server, which comes back as `unanswered`.
   *
   * `accepted` is the flight starting; `state.self.taxiFlight` is true for
   * the ride and flips false on landing. The fare is charged by the server
   * and shows on `state.money`.
   */
  async activateTaxi(
    npcGuid: GuidOrUnit,
    dest: TaxiDest | readonly TaxiDest[],
    options: TaxiOptions = {},
  ): Promise<WithResolved<ActivateTaxiResult>> {
    return this.byName(npcGuid, "activateTaxi(npcGuid, dest)", async (id) => {
      const window = this.state.lastTaxiNodes(id);
      if (window === undefined) {
        throw new Error(
          `activateTaxi(${id}, ${JSON.stringify(dest)}): no flight master window has been observed for ${id} — ` +
            `open one first with showTaxiNodes(guid) (gossipHello on a visible flight master), then fly.`,
        );
      }
      const hops = Array.isArray(dest) ? (dest as readonly TaxiDest[]) : [dest as TaxiDest];
      if (hops.length === 0) throw new Error(`activateTaxi(${id}, []): the hop list is empty — name at least one destination`);
      const chain = hops.map((h) => resolveTaxiNode(window, h));
      const to = chain[chain.length - 1]!;
      const via = chain.slice(0, -1);
      const sinceSeq = this.events.recent(1)[0]?.seq;
      if (chain.length === 1) {
        await this.raw("CMSG_ACTIVATETAXI", [{ guid: id }, { u32: window.current.nodeId }, { u32: to.nodeId }]);
      } else {
        const nodes = [window.current, ...chain];
        await this.raw("CMSG_ACTIVATETAXIEXPRESS", [{ guid: id }, { u32: nodes.length }, ...nodes.map((n) => ({ u32: n.nodeId }))]);
      }
      // Player::ActivateTaxiPathTo returns without a reply when no single
      // flight path joins two consecutive nodes of the chain; every other
      // refusal is answered, in the same server tick as the request.
      // Operator's wording, 2026-10-16.
      const silence =
        `no reply: the server stays silent when no single flight path joins two consecutive nodes. Give the route as ` +
        `hops — activateTaxi(guid, [hop, ..., ${JSON.stringify(hops[hops.length - 1])}]) — or fly one hop toward it first.` +
        (chain.length === 1 ? "" : " It does not say which pair; fly the chain in shorter pieces to find it.");
      let event: StreamEvent;
      try {
        event = await this.waitEvent(
          (e) => isEvent(e, "SMSG_ACTIVATETAXIREPLY") && !isDecodeError(e.data) && (sinceSeq === undefined || e.seq > sinceSeq),
          { timeout: options.timeout ?? 10_000, description: `the SMSG_ACTIVATETAXIREPLY answering activateTaxi(${id}, ${JSON.stringify(dest)})` },
        );
      } catch (e) {
        if (!(e instanceof EventTimeoutError)) throw e;
        this.noteActionHint("activateTaxi", "unanswered", silence);
        return { ok: false, status: "unanswered", reply: undefined, from: window.current, via, to, hint: silence };
      }
      const reply = (event.data as ActivateTaxiReplyData).reply;
      if (reply === 0) {
        return { ok: true, status: "accepted", reply: 0, from: window.current, via, to };
      }
      const named = TAXI_REPLY_HINTS[reply];
      const hint = named === undefined ? `the server refused the flight with reply ${reply}, a code the SDK does not name` : named;
      this.noteActionHint("activateTaxi", "refused", hint);
      return { ok: false, status: "refused", reply, from: window.current, via, to, hint };
    });
  }

  /**
   * Get off the mount, as the client's Dismount does: `CMSG_CANCEL_MOUNT_AURA`
   * (no body; `HandleCancelMountAuraOpcode` dismounts and removes every
   * mount aura), then wait for `state.self.mounted` to read false. Refused
   * from the state cache, nothing sent, when the character is not mounted or
   * is on a flight path (see `DismountResult`).
   */
  async dismount(options: DismountOptions = {}): Promise<DismountResult> {
    if (this.state.self.taxiFlight?.value === true) {
      const hint = "on a flight path: the rider stays mounted until the landing (state.self.taxiFlight turns false)";
      this.noteActionHint("dismount", "in_flight", hint);
      return { ok: false, status: "in_flight", hint };
    }
    // Hovering after a flight: off the mount the body falls from here, and
    // the server charges the fall. Refused with nothing sent (operator
    // decision); a flight to a ground point lands first.
    if (this.state.self.airborne?.value === true) {
      const hint =
        "you are in the air on your flying mount (state.self.airborne); dismounting here drops you from this height. " +
        "Land first: moveTo a point on the ground, then dismount. Nothing was sent.";
      this.noteActionHint("dismount", "airborne", hint);
      return { ok: false, status: "airborne", hint };
    }
    if (this.state.self.mounted?.value === false) {
      const hint = "not mounted (state.self.mounted is false); nothing was sent";
      this.noteActionHint("dismount", "not_mounted", hint);
      return { ok: false, status: "not_mounted", hint };
    }
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_CANCEL_MOUNT_AURA");
    const off = (): boolean => {
      const m = this.state.self.mounted;
      return m !== undefined && m.value === false && (sinceSeq === undefined || m.seq > sinceSeq);
    };
    if (!off()) {
      try {
        await this.waitEvent(() => off(), {
          timeout: options.timeout ?? 3000,
          description: "the mount coming off (UNIT_FLAG_MOUNT cleared on our own unitFlags)",
        });
      } catch (e) {
        if (!(e instanceof EventTimeoutError)) throw e;
      }
    }
    if (off()) return { ok: true, status: "dismounted" };
    const hint =
      "no update clearing the mount arrived after CMSG_CANCEL_MOUNT_AURA; read state.self.mounted before trying " +
      "again (the server answers a character that is not mounted with only a system line)";
    this.noteActionHint("dismount", "unconfirmed", hint);
    return { ok: false, status: "unconfirmed", hint };
  }

  /**
   * Click a unit's spellclick — the vehicle cursor on a mount with seats, a
   * cannon, a cart, a quest's steed: `CMSG_SPELLCLICK` with the unit's guid,
   * which the server answers by casting the unit's spellclick spell at the
   * character (`Unit::HandleSpellClick`; a vehicle's ride aura seats it) or
   * by doing nothing, silently (out of range, a condition unmet). Ack-only:
   * a seat shows as `state.self.vehicle` from the boarding spline, a driving
   * seat or a possession as `state.self.control` naming the unit, whose
   * spells are then on `state.pet()` (cast with `petCast`). Refused before
   * anything is sent when the unit in view carries no spellclick flag
   * (`no_spellclick`: nothing to click, or its seats are full).
   */
  spellClick(target: GuidOrUnit): Promise<WithResolved<SpellClickResult>> {
    return this.byName(target, "spellClick(guid)", async (guid): Promise<SpellClickResult> => {
      const flags = this.state.nearby.get(guid)?.fields.get("npcFlags")?.value;
      if (flags !== undefined && (flags & UNIT_NPC_FLAG_SPELLCLICK) === 0) {
        const hint =
          `${guid} has no spellclick (UNIT_NPC_FLAG_SPELLCLICK is off on its npcFlags): nothing to click, or its ` +
          `seats are full; nothing was sent. A unit that takes the click lists "spellClick" in its state.units() roles.`;
        this.noteActionHint("spellClick", "no_spellclick", hint);
        return { ok: false, status: "no_spellclick", hint };
      }
      const ack = await this.raw("CMSG_SPELLCLICK", [{ guid }]);
      return { ok: true, status: "sent", ack };
    });
  }

  /**
   * Leave the vehicle the character sits in, the way the Leave Vehicle
   * button does (`vehicle_exit`: `CMSG_DISMISS_CONTROLLED_VEHICLE` from the
   * driving seat, which hands the vehicle's last position back, else
   * `CMSG_REQUEST_VEHICLE_EXIT`), and wait for the exit spline that clears
   * `state.self.vehicle`. Not aboard, nothing is sent (`not_in_vehicle`). A
   * possessed unit (the Eye of Acherus) is not a vehicle: it is left with its
   * own recall spell on `state.pet()`, or when the possession ends.
   */
  async leaveVehicle(options: LeaveVehicleOptions = {}): Promise<LeaveVehicleResult> {
    const aboard = this.state.self.vehicle;
    if (aboard === undefined) {
      const hint = "not in a vehicle (state.self.vehicle is undefined); nothing was sent";
      this.noteActionHint("leaveVehicle", "not_in_vehicle", hint);
      return { ok: false, status: "not_in_vehicle", hint };
    }
    try {
      await this.action({ action: "vehicle_exit" });
    } catch (e) {
      // The module's own reading disagreed (the seat ended between the cache
      // and the send): the same value, not a throw.
      if (!(e instanceof WrathRequestError && e.code === "not_in_vehicle")) throw e;
      const hint = "not in a vehicle (the module found no seat when the request arrived); nothing was sent";
      this.noteActionHint("leaveVehicle", "not_in_vehicle", hint);
      return { ok: false, status: "not_in_vehicle", hint };
    }
    const off = (): boolean => this.state.self.vehicle === undefined;
    if (!off()) {
      try {
        await this.waitEvent(() => off(), {
          timeout: options.timeout ?? 5000,
          description: "the exit spline off the vehicle seat (SMSG_MONSTER_MOVE with transportExit for our own guid)",
        });
      } catch (e) {
        if (!(e instanceof EventTimeoutError)) throw e;
      }
    }
    if (off()) return { ok: true, status: "left" };
    const hint =
      `no exit spline arrived after the request to leave ${aboard.value.guid} (seat ${aboard.value.seat}); the seat ` +
      "may not allow leaving (the server logs that and sends nothing) or the vehicle is mid-script. Read " +
      "state.self.vehicle before trying again.";
    this.noteActionHint("leaveVehicle", "unconfirmed", hint);
    return { ok: false, status: "unconfirmed", hint };
  }

  /**
   * Move to another seat of the vehicle the character sits in, the vehicle
   * frame's seat click (`vehicle_change_seat`:
   * `CMSG_CHANGE_SEATS_ON_CONTROLLED_VEHICLE` from the driving seat, else
   * `CMSG_REQUEST_VEHICLE_SWITCH_SEAT`), and wait for the boarding spline
   * that puts `state.self.vehicle.seat` at `seat`. Seats are the 0-based
   * indices of the vehicle's seats; the server refuses a taken seat, one the
   * current seat's flags forbid leaving for, and one that does not exist,
   * all silently (`unconfirmed`). Not aboard, nothing is sent.
   */
  async changeSeat(seat: number, options: ChangeSeatOptions = {}): Promise<ChangeSeatResult> {
    const aboard = this.state.self.vehicle;
    if (aboard === undefined) {
      const hint = "not in a vehicle (state.self.vehicle is undefined); nothing was sent";
      this.noteActionHint("changeSeat", "not_in_vehicle", hint);
      return { ok: false, status: "not_in_vehicle", hint };
    }
    const sinceSeq = this.state.lastSeq;
    try {
      await this.action({ action: "vehicle_change_seat", seat });
    } catch (e) {
      if (!(e instanceof WrathRequestError && e.code === "not_in_vehicle")) throw e;
      const hint = "not in a vehicle (the module found no seat when the request arrived); nothing was sent";
      this.noteActionHint("changeSeat", "not_in_vehicle", hint);
      return { ok: false, status: "not_in_vehicle", hint };
    }
    const seated = (): boolean => {
      const v = this.state.self.vehicle;
      return v !== undefined && v.value.seat === seat && v.seq > sinceSeq;
    };
    if (!seated()) {
      try {
        await this.waitEvent(() => seated(), {
          timeout: options.timeout ?? 5000,
          description: `the boarding spline onto seat ${seat} (SMSG_MONSTER_MOVE_TRANSPORT for our own guid)`,
        });
      } catch (e) {
        if (!(e instanceof EventTimeoutError)) throw e;
      }
    }
    if (seated()) return { ok: true, status: "seated", seat };
    const hint =
      `no boarding spline onto seat ${seat} of ${aboard.value.guid} arrived; the seat is taken, seat ${aboard.value.seat} ` +
      "does not allow switching, or there is no such seat (the server refuses all three silently). Read " +
      "state.self.vehicle before trying again.";
    this.noteActionHint("changeSeat", "unconfirmed", hint);
    return { ok: false, status: "unconfirmed", hint };
  }

  /**
   * Make an inn the hearthstone's home, the way a client does it: open the
   * innkeeper's gossip menu, choose the bind option ("Make this inn your
   * home." by default), answer the server's `SMSG_BINDER_CONFIRM` with
   * `CMSG_BINDER_ACTIVATE`, and return the `SMSG_BINDPOINTUPDATE` that
   * follows — the new destination, also on `state.self.bindPoint`.
   *
   * Throws (nothing further dispatched) when the menu has no such option;
   * the message lists the options. The server declines silently when the
   * NPC is not an innkeeper in range or the character is dead, which shows
   * as the confirm never arriving (`EventTimeoutError`).
   */
  async bindAtInnkeeper(npcGuid: GuidOrUnit, options: BindOptions = {}): Promise<WithResolved<BindResult>> {
    return this.byName(npcGuid, "bindAtInnkeeper(npcGuid)", async (id) => {
      const far = this.outOfReach(id, "innkeeper");
      if (far !== undefined) {
        this.noteActionHint("bindAtInnkeeper", "too_far", far.hint);
        return { ok: false, status: "too_far", distance: far.distance, hint: far.hint };
      }
      const timeout = options.timeout ?? 10_000;
      const sinceSeq = this.events.recent(1)[0]?.seq;
      await this.gossipHello(id);
      const menuEvent = await this.waitEvent(
        (e) =>
          isEvent(e, "SMSG_GOSSIP_MESSAGE") &&
          !isDecodeError(e.data) &&
          guidKey((e.data as GossipMessageData).guid) === id &&
          (sinceSeq === undefined || e.seq > sinceSeq),
        { timeout, description: `the innkeeper's menu (SMSG_GOSSIP_MESSAGE) for ${id}` },
      );
      const menu = menuEvent.data as GossipMessageData;
      let choice: { menuId: number; optionId: number };
      if (options.option !== undefined) {
        choice = this.resolveGossipOption(id, options.option);
      } else {
        const home = menu.options.filter((o) => /home/i.test(o.text));
        if (home.length !== 1) {
          throw new Error(
            `bindAtInnkeeper(${id}): the menu that opened has ${home.length === 0 ? "no" : home.length} option(s) mentioning ` +
              `"home" — is this NPC an innkeeper (state.units({ role: "innkeeper" }))? Pass { option } to pick one of: ` +
              menu.options.map((o) => `${o.optionId}:${JSON.stringify(o.text)}`).join(", "),
          );
        }
        choice = { menuId: menu.menuId, optionId: home[0]!.optionId };
      }
      await this.gossipSelect(id, choice.menuId, choice.optionId);
      const confirm = await this.waitEvent(
        (e) =>
          isEvent(e, "SMSG_BINDER_CONFIRM") && !isDecodeError(e.data) && guidKey((e.data as { guid: string }).guid) === id && e.seq > menuEvent.seq,
        { timeout, description: `the innkeeper's confirm (SMSG_BINDER_CONFIRM) from ${id}` },
      );
      await this.raw("CMSG_BINDER_ACTIVATE", [{ guid: id }]);
      const bound = await this.waitEvent(
        (e) => isEvent(e, "SMSG_BINDPOINTUPDATE") && !isDecodeError(e.data) && e.seq > confirm.seq,
        { timeout, description: `the new bind point (SMSG_BINDPOINTUPDATE) after confirming with ${id}` },
      );
      const d = bound.data as BindPointUpdateData;
      return {
        ok: true,
        status: "bound",
        bindPoint: { map: d.map, x: d.x, y: d.y, z: d.z, area: { id: d.areaId, name: d.areaName } },
      };
    });
  }

  /**
   * Buy one spell from a trainer and wait for the server's verdict.
   *
   * Races `SMSG_TRAINER_BUY_SUCCEEDED` against `SMSG_TRAINER_BUY_FAILED` for
   * this spell id, so a refusal costs one round trip rather than the whole
   * timeout. The refusal is returned, not thrown: it is the game answering,
   * and `hint` names the likely causes and points back at `trainerList`.
   */
  async buySpell(
    npcGuid: GuidOrUnit,
    spellId: number,
    options: TrainerOptions = {},
  ): Promise<WithResolved<BuySpellResult>> {
    return this.byName(npcGuid, "buySpell(npcGuid, spellId)", async (id) => {
      // The core drops a buy from out of range without a word, as it does the list.
      const far = this.outOfReach(id, "trainer");
      if (far !== undefined) {
        this.noteActionHint("buySpell", "too_far", far.hint);
        return { ok: false, status: "too_far", spellId, distance: far.distance, hint: far.hint };
      }
      const sinceSeq = this.events.recent(1)[0]?.seq;
      await this.trainerBuySpellAsync(id, spellId);
      const isFor = (e: StreamEvent, opcode: "SMSG_TRAINER_BUY_SUCCEEDED" | "SMSG_TRAINER_BUY_FAILED") =>
        isEvent(e, opcode) &&
        !isDecodeError(e.data) &&
        (e.data as { spellId: number }).spellId === spellId;
      const event = await this.waitEvent(
        (e) =>
          (isFor(e, "SMSG_TRAINER_BUY_SUCCEEDED") || isFor(e, "SMSG_TRAINER_BUY_FAILED")) &&
          (sinceSeq === undefined || e.seq > sinceSeq),
        {
          timeout: options.timeout ?? 10_000,
          description:
            `the verdict for buying spell ${spellId} from ${id} ` +
            `(SMSG_TRAINER_BUY_SUCCEEDED or SMSG_TRAINER_BUY_FAILED)`,
        },
      );
      if (event.opcode === "SMSG_TRAINER_BUY_SUCCEEDED") {
        // What it taught arrives before the verdict. A profession's rank
        // teaches spells of other ids, the ones there are to cast.
        const learned = this.events
          .recent()
          .filter((e) => (sinceSeq === undefined || e.seq > sinceSeq) && e.seq < event.seq && !isDecodeError(e.data))
          .filter((e) => isEvent(e, "SMSG_LEARNED_SPELL") || isEvent(e, "SMSG_SUPERCEDED_SPELL"))
          .map((e) => (e.data as LearnedSpellData).spellId);
        const others = [...new Set(learned)].filter((id) => id !== spellId).map((id) => ({ spellId: id, name: this.state.bookSpell(id)?.name }));
        return { ok: true, status: "learned", spellId, ...(others.length === 0 ? {} : { learned: others }) };
      }
      const reason = (event.data as TrainerBuyFailedData).reason;
      const named = TRAINER_BUY_FAIL_HINTS[reason];
      const hint =
        `the trainer refused (reason ${reason}${named ? `: ${named}` : ""}) — the usual causes are ` +
        `too little money and a spell that is not learnable yet; sdk.trainerList(npcGuid) reports ` +
        `each spell's cost, learnable and affordable`;
      this.noteActionHint("buySpell", "buy_failed", hint);
      return { ok: false, status: "buy_failed", spellId, reason, hint };
    });
  }

  /**
   * Hand a finished quest back and take a reward.
   *
   * `quest_complete` is answered either with the reward offer or with
   * `SMSG_QUESTGIVER_REQUEST_ITEMS`. A *completable* REQUEST_ITEMS is how the
   * core answers item-delivery quests — re-asking with `quest_complete` gets
   * the same answer forever (roster-opus-20260822); what a client does there
   * is "Continue", `CMSG_QUESTGIVER_REQUEST_REWARD`, which the core answers
   * with the OFFER_REWARD window (`HandleQuestgiverRequestRewardOpcode`), so
   * the call sends that and goes on from the offer like any other turn-in. A
   * `completable: false` is the questgiver saying no: `not_complete` when the
   * quest log agrees, `wrong_questgiver` when the log says the objectives are
   * done — that refusal means another NPC ends this quest. Nothing is sent when
   * the NPC's current marker already says no turn-in is ready there and the
   * quest log does not show the quest complete (`not_ready`), or the cached
   * positions put it out of reach (`too_far`).
   *
   * A reward window offering two or more choice items, with no `rewardIndex`
   * passed, is not answered: the call returns `choose_reward` with the
   * choices, as a client's window waits for the player to pick, and a second
   * call with the index takes it. Defaulting to the first choice hid the
   * choice entirely (operator decision, 2026-10-05). An explicit index, or a
   * window with one choice or none, completes as before. Collect quests reach
   * the same window through the request-reward step above, so their choices
   * show too (the REQUEST_ITEMS window carries no reward list).
   */
  async turnInQuest(
    npcGuid: GuidOrUnit,
    questId: number,
    rewardIndex?: number,
    options: QuestOptions = {},
  ): Promise<WithResolved<QuestTurnInResult>> {
    return this.byName(npcGuid, "turnInQuest(npcGuid, questId)", async (npcId) => {
      const timeout = options.timeout ?? 10_000;
      const isFor = (e: StreamEvent, opcode: "SMSG_QUESTGIVER_OFFER_REWARD" | "SMSG_QUESTGIVER_REQUEST_ITEMS") =>
        isEvent(e, opcode) &&
        !isDecodeError(e.data) &&
        (e.data as { questId: number }).questId === questId;

      // The server already said what this NPC has for us (its questgiver
      // marker, received before the call), and nothing it ends is ready: a
      // turn-in there cannot succeed, and the core mostly answers it with
      // silence, so waiting the timeout out would only confirm what is
      // already known (three 0.5 probes lost 20–40s a run to it). Only a
      // marker newer than the last quest-log or level change, than the NPC's
      // last faction change, and than the last quest exchange the fields may
      // not show yet, counts; an unobserved or older one sends, as before.
      // Ahead of the range check, as in `questOffer`: an NPC with nothing to
      // hand in has nothing to walk over for.
      //
      // A quest the log shows complete always sends, whatever the marker, as
      // a client does not gate a turn-in on the icon: the core computes the
      // marker through gates `HandleQuestgiverCompleteQuest` does not apply.
      // It leaves out an ender whose QUEST_AVAILABLE conditions fail, a
      // script may override it, and it reads `none` for a creature that was
      // hostile when asked, which a reputation change can end with no field
      // on the NPC moving; the turn-in checks only that the NPC ends the
      // quest and is not hostile now. Balos Jacken's `none` from the fight
      // refused quest 1286 that way (see `freshQuestgiverMarkerOf`).
      const marker = freshQuestgiverMarkerOf(this.state, npcId, this.questExchangeSeq, "reward", questId);
      const doneInLog = this.state.quest(questId)?.complete === true;
      if (marker !== undefined && TURN_IN_NOT_READY.has(marker.name) && !doneInLog) {
        const hint =
          `${questgiverMarkerClause(marker)} Nothing was sent. ` +
          'state.units({ questGiver: "reward" }) lists every NPC in view ready to take a turn-in.';
        this.noteActionHint("turnInQuest", "not_ready", hint);
        return { ok: false, status: "not_ready", questId, marker: marker.name, hint };
      }

      // Out-of-range quest_complete is silently ignored by the server and burns
      // the whole timeout (roster-opus-20260822 turn ~28). Fail fast only when
      // the cache proves the NPC is out of reach (INTERACT_REACH_CEILING);
      // closer than that, a large NPC may still be in reach, so the call goes
      // out and a silence gets the honest timeout.
      const distance = distanceToUnit(this.state, npcId);
      const tooFar = interactOutOfReach(this.state, npcId);
      if (tooFar !== undefined) {
        const hint = tooFarHint("questgiver", tooFar);
        this.noteActionHint("turnInQuest", "too_far", hint);
        return { ok: false, status: "too_far", questId, distance: tooFar, hint };
      }

      {
        const sinceSeq = this.events.recent(1)[0]?.seq;
        await this.questComplete(npcId, questId);
        let answer = await this
          .waitEvent(
            (e) =>
              (isFor(e, "SMSG_QUESTGIVER_OFFER_REWARD") || isFor(e, "SMSG_QUESTGIVER_REQUEST_ITEMS")) &&
              (sinceSeq === undefined || e.seq > sinceSeq),
            {
              timeout,
              description:
                `the turn-in answer for quest ${questId} (SMSG_QUESTGIVER_OFFER_REWARD or _REQUEST_ITEMS) — ` +
                questgiverSilence(
                  distance,
                  `does not end quest ${questId}, or the objectives are not complete`,
                  `Check state.quest(${questId}).complete, and use the search_reference tool for who ends ` +
                    `quest ${questId} — the giver of a quest is often not its ender. ` +
                    `state.units({ questGiver: "reward" }) lists every NPC in view ready to take a turn-in.`,
                  questgiverMarkerOf(this.state, npcId, "reward", questId),
                ),
            },
          )
          .catch((e: unknown) => {
            throw withDistance(e, distance);
          });
        if (answer.opcode === "SMSG_QUESTGIVER_REQUEST_ITEMS") {
          const req = answer.data as QuestGiverRequestItemsData;
          if (!req.completable) {
            const logComplete = this.state.quest(questId)?.complete === true;
            if (logComplete) {
              return {
                ok: false,
                status: "wrong_questgiver",
                questId,
                hint: "the quest log says the objectives are complete but this NPC refused — a different NPC ends this quest; check the quest text for who to return to",
              };
            }
            return {
              ok: false,
              status: "not_complete",
              questId,
              hint: "the questgiver refused and the quest log agrees the objectives are unfinished — check state.quest(questId).counts",
            };
          }
          // Completable REQUEST_ITEMS: the client's "Continue". The core
          // completes the quest and answers with the reward window, from
          // which the turn-in goes on as for any other quest.
          await this.questRequestReward(npcId, questId);
          answer = await this.waitEvent((e) => isFor(e, "SMSG_QUESTGIVER_OFFER_REWARD"), {
            timeout,
            sinceSeq: answer.seq + 1,
            description:
              `the reward window for quest ${questId} (SMSG_QUESTGIVER_OFFER_REWARD) after its request-items ` +
              `window said it was completable — the core stays silent when it is not`,
          });
        }
        if (rewardIndex === undefined) {
          const offer = answer.data as QuestGiverOfferRewardData;
          if (offer.choiceRewards.length >= 2) {
            const choices = await this.rewardChoices(offer, timeout);
            const hint =
              `the reward window offers ${choices.length} items to choose from and no rewardIndex was passed, so ` +
              `nothing was chosen and the quest is still in your log — call turnInQuest(npc, ${questId}, index) ` +
              `with the index of the one you want`;
            this.noteActionHint("turnInQuest", "choose_reward", hint);
            return { ok: false, status: "choose_reward", questId, choices, hint };
          }
        }
        await this.questChooseReward(npcId, questId, rewardIndex ?? 0);
        // Raced against the completion: a reward that does not fit answers the
        // choose with SMSG_INVENTORY_CHANGE_FAILURE and *no* completion — before
        // this race, a full bag was indistinguishable from silence and burned
        // the whole timeout (morning-opus-1).
        const complete = await this.waitEvent(
          (e) =>
            (isEvent(e, "SMSG_QUESTGIVER_QUEST_COMPLETE") &&
              !isDecodeError(e.data) &&
              (e.data as QuestGiverQuestCompleteData).questId === questId) ||
            (isEvent(e, "SMSG_INVENTORY_CHANGE_FAILURE") && !isDecodeError(e.data)),
          {
            timeout,
            sinceSeq: answer.seq + 1,
            description: `SMSG_QUESTGIVER_QUEST_COMPLETE for quest ${questId} (or SMSG_INVENTORY_CHANGE_FAILURE)`,
          },
        );
        if (complete.opcode === "SMSG_INVENTORY_CHANGE_FAILURE") {
          const fail = complete.data as InventoryChangeFailureData;
          const named = inventoryResultText(fail.result);
          const hint =
            `the reward could not be stored (InventoryResult ${fail.result}${named ? `: ${named}` : ""}) — ` +
            `free a bag slot (sell or destroyItem), then turn in again`;
          this.noteActionHint("turnInQuest", "inventory_full", hint);
          return { ok: false, status: "inventory_full", questId, result: fail.result, hint };
        }
        const d = complete.data as QuestGiverQuestCompleteData;
        return { ok: true, status: "complete", questId, xp: d.xp, money: d.money };
      }
    });
  }

  /**
   * Wait until the quest log says a quest's objectives are done.
   *
   * The quest log — not an event — is the source, because the core does not
   * emit `SMSG_QUESTUPDATE_COMPLETE` for kill objectives at the pinned commit:
   * the only thing that reports a finished kill objective to a client is the
   * completion bit in the served quest-log state field. Resolves with the log
   * entry, whose `counts` are the objective counters; throws
   * `EventTimeoutError` if it never completes, because a quest that is still
   * unfinished is the absence of an outcome rather than one.
   */
  waitForQuestObjective(questId: number, options: QuestOptions = {}): Promise<QuestLogEntry> {
    return this.waitForState(
      () => {
        const q = this.state.quest(questId);
        return q?.complete === true ? q : undefined;
      },
      options.timeout ?? 60_000,
      `quest ${questId} objectives to read complete in the quest log`,
    );
  }

  /**
   * The objective areas of quests in the log, as a client's world map and
   * quest tracker draw them: `CMSG_QUEST_POI_QUERY` for the quests asked
   * (every quest in the log when none is named), answered by
   * `SMSG_QUEST_POI_QUERY_RESPONSE` and kept in `state.questPois`. Each area
   * is a polygon of world x/y points (no z) on `map`, the frame `moveTo`
   * takes; `objectiveIndex` -1 is where the quest is turned in. A quest the
   * server has no areas for comes back with `pois: []`.
   */
  async questAreas(questIds?: number | readonly number[], options: QuestAreasOptions = {}): Promise<QuestAreasResult> {
    const timeout = options.timeout ?? 10_000;
    const log = this.state.questLog;
    const inLog = new Set(log.map((q) => q.questId));
    const asked = questIds === undefined ? [...inLog] : [...new Set(typeof questIds === "number" ? [questIds] : questIds)];
    if (asked.length === 0) {
      const hint = "questAreas: the quest log is empty — there is nothing to ask the server about";
      this.noteActionHint("questAreas", "no_quests", hint);
      return { ok: false, status: "no_quests", hint };
    }
    const missing = asked.filter((id) => !inLog.has(id));
    if (missing.length > 0) {
      const hint =
        `questAreas: quest ${missing.join(", ")} is not in the quest log, and the server answers only for quests the log holds — ` +
        `state.questLog lists them`;
      this.noteActionHint("questAreas", "not_in_log", hint);
      return { ok: false, status: "not_in_log", hint };
    }
    // Every id is in the log, which holds at most MAX_QUEST_LOG_SIZE (25), the
    // most one query may name (WorldSession::HandleQuestPOIQuery drops a longer
    // one unanswered), so one query always covers the ask.
    return { ok: true, status: "answered", quests: await this.askQuestAreas(asked, timeout) };
  }

  /**
   * The objective areas of quests in the log, in the order asked: the
   * server's answer to a `CMSG_QUEST_POI_QUERY`, or the same answer again
   * when every quest asked was answered less than `QUEST_POI_FRESH_MS` ago or
   * is in a query still in flight. The core kicks a session that sends more
   * than 25 of these in a second (`antidos_opcode_policies`, opcode 483,
   * policy Kick), and a loop calling this did, four times in one run, for
   * minutes each; so a query is also held while `QUEST_POI_PER_SECOND` have
   * gone out in the last second. Throws `EventTimeoutError` when no answer
   * comes in time.
   */
  private async askQuestAreas(
    asked: readonly number[],
    timeout: number,
  ): Promise<{ readonly questId: number; readonly title: string | undefined; readonly pois: readonly QuestPoi[] }[]> {
    const answer = (pois: (id: number) => readonly QuestPoi[]) =>
      asked.map((questId) => ({ questId, title: this.state.quests.get(questId)?.value.title, pois: pois(questId) }));
    const now = Date.now();
    if (asked.every((id) => now - (this.poiAnswers.get(id)?.at ?? -Infinity) < QUEST_POI_FRESH_MS)) {
      return answer((id) => this.poiAnswers.get(id)!.pois);
    }
    for (const q of this.poiInFlight) {
      if (asked.every((id) => q.ids.has(id))) {
        const reply = await q.reply;
        return answer((id) => reply.get(id) ?? []);
      }
    }
    const query = { ids: new Set(asked), reply: this.sendQuestPoiQuery(asked, timeout) };
    this.poiInFlight.add(query);
    try {
      const reply = await query.reply;
      return answer((id) => reply.get(id) ?? []);
    } finally {
      this.poiInFlight.delete(query);
    }
  }

  /** One `CMSG_QUEST_POI_QUERY`, once the send rate allows it, and its answer by quest, recorded in `poiAnswers`. */
  private async sendQuestPoiQuery(asked: readonly number[], timeout: number): Promise<ReadonlyMap<number, readonly QuestPoi[]>> {
    for (;;) {
      const now = Date.now();
      while (this.poiSentAt.length > 0 && now - this.poiSentAt[0]! >= 1_000) this.poiSentAt.shift();
      if (this.poiSentAt.length < QUEST_POI_PER_SECOND) {
        this.poiSentAt.push(now);
        break;
      }
      await this.sleepAborting(1_000 - (now - this.poiSentAt[0]!) + 1, "the quest-area query rate (at most 10 a second)");
    }
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.raw("CMSG_QUEST_POI_QUERY", [{ u32: asked.length }, ...asked.map((id) => ({ u32: id }))]);
    const reply = await this.waitEvent(
      (e) =>
        (sinceSeq === undefined || e.seq > sinceSeq) &&
        isEvent(e, "SMSG_QUEST_POI_QUERY_RESPONSE") &&
        !isDecodeError(e.data) &&
        asked.every((id) => (e.data as QuestPoiQueryResponseData).quests.some((q) => q.questId === id)),
      { timeout, description: `the objective areas of quest ${asked.join(", ")} (SMSG_QUEST_POI_QUERY_RESPONSE)` },
    );
    const answered = new Map((reply.data as QuestPoiQueryResponseData).quests.map((q) => [q.questId, q.pois] as const));
    const at = Date.now();
    for (const id of asked) this.poiAnswers.set(id, { pois: answered.get(id) ?? [], at });
    return answered;
  }

  /**
   * Our own guid as a map key, once the session response has seeded it.
   *
   * Optional-chained on `this.state` because introspection idioms read getters
   * off the prototype (where `this` has no fields) — that must yield
   * `undefined`, not a TypeError (observed in live runs, 4 of them).
   */
  get selfKey(): string | undefined {
    return this.state?.self?.guid;
  }

  // --------------------------------------------------------------- internals

  /**
   * Resolve a `gossipSelect` option (text or numeric id) against the menu last
   * observed open for `guid`. Throws — nothing is dispatched — for a missing
   * menu, no match, an ambiguous text, or an id that is not on the menu, each
   * message listing the options.
   */
  private resolveGossipOption(guid: string, option: string | number): { menuId: number; optionId: number; coded: boolean } {
    const menu = this.state.lastGossip(guidKey(guid));
    if (!menu) {
      throw new TypeError(
        `gossipSelect(guid, option): no gossip menu has been observed open for ${guid} — open one first ` +
          `with gossipHello(guid) (or questList), then select. If you already have the ids, use the raw ` +
          `form gossipSelect(guid, menuId, optionId).`,
      );
    }
    const list = menu.options.map((o) => `[${o.optionId}] ${JSON.stringify(o.text)}`).join(", ");
    if (typeof option === "number") {
      const found = menu.options.find((o) => o.optionId === option);
      if (!found) {
        throw new TypeError(
          `gossipSelect(guid, ${option}): the menu currently open for ${guid} has no option ${option}. ` +
            `Options are: ${list}.`,
        );
      }
      return { menuId: menu.menuId, optionId: found.optionId, coded: found.coded };
    }
    const hit = resolveName(option, menu.options, (o) => o.text);
    if (hit.kind === "one") return { menuId: menu.menuId, optionId: hit.value.optionId, coded: hit.value.coded };
    if (hit.kind === "none") {
      throw new TypeError(
        `gossipSelect(guid, ${JSON.stringify(option)}): no option on the menu currently open for ${guid} ` +
          `matches. Options are: ${list}. Pass the exact text, a unique substring, or the numeric optionId.`,
      );
    }
    const both = hit.candidates.map((o) => `[${o.optionId}] ${JSON.stringify(o.text)}`).join(", ");
    throw new TypeError(
      `gossipSelect(guid, ${JSON.stringify(option)}): matches ${hit.candidates.length} options on the menu open ` +
        `for ${guid}: ${both}. Use the exact text, a longer unique substring, or the numeric optionId.`,
    );
  }

  /** One `POST /action`, with the session token filled in. */
  private action(body: ActionBody): Promise<ActionResponse> {
    // `CMSG_LOOT` ends a cast in progress (`HandleLootOpcode`): see `castVerdict`.
    if (body.action === "loot" || body.action === "loot_all") this.ownLootAt = Date.now();
    const sent = this.request("POST", "/action", { token: this.token, ...body }, actionResponseSchema);
    if (!QUEST_EXCHANGE_ACTIONS.has(body.action)) return sent;
    return sent.then((ack) => {
      const latest = this.events.recent(1)[0]?.seq;
      if (latest !== undefined) this.questExchangeSeq = Math.max(this.questExchangeSeq, latest);
      return ack;
    });
  }

  /**
   * Send `quest_list` (on a questgiver game object, `interact`, as a client
   * does) and return the offer the questgiver answered with.
   *
   * The one place the answer shapes are reconciled, shared by
   * `questsAvailableFrom` and `acceptQuestFrom` so they can never drift:
   * a gossip-flagged questgiver replies `SMSG_GOSSIP_MESSAGE` with the quests
   * embedded, and an NPC without the gossip flag whose menu holds exactly one
   * quest skips the list and sends that quest's window
   * (`Player::SendPreparedQuest`): `SMSG_QUESTGIVER_QUEST_DETAILS` for an
   * offer, or `_REQUEST_ITEMS` / `_OFFER_REWARD` for a quest in the log it
   * ends or one that completes on the spot. Before these were read, every such
   * NPC timed out although the server had answered, and runs fell back to
   * the raw questDetails + questAccept.
   *
   * The list shapes match on opcode and a `sinceSeq` floor, not on the
   * event's guid: that is how `acceptQuestFrom` has always behaved, and
   * narrowing it here would change a shipped helper. Two overlapping calls
   * against *different* NPCs can therefore cross answers; one at a time is
   * the contract. The single-quest windows also match on the NPC's guid,
   * because turn-ins and quest-start items send the same opcodes.
   */
  private async questOffer(npcGuid: GuidArg, timeout: number): Promise<QuestOfferOutcome> {
    const sinceSeq = this.events.recent(1)[0]?.seq;
    const distance = distanceToUnit(this.state, npcGuid);
    const marker = freshQuestgiverMarkerOf(this.state, npcGuid, this.questExchangeSeq, "available");
    if (marker !== undefined && OFFERS_NOTHING.has(marker.name)) {
      // The server already said what this NPC has for us (its questgiver
      // marker, received before the call), and it is not a quest on offer — a
      // turn-in-only or empty-handed NPC answers a quest_list with silence, so
      // waiting the timeout out would only confirm what is already known. Only
      // a marker newer than the last quest-log or level change, than the NPC's
      // last faction change, and than the last quest exchange, counts, as in
      // `turnInQuest`: right after a turn-in the marker still reads `reward`
      // while the next quest of the chain is already on offer, and a call
      // made the moment the turn-in resolves comes before the slot has
      // cleared. An unobserved or older marker sends, as before.
      return {
        nothing: marker,
        hint:
          `${questgiverMarkerClause(marker)} Nothing was sent. ` +
          'Use the search_reference tool for who offers the quest you are after; state.units({ questGiver: "available" }) lists every NPC in view with a quest on offer.',
      };
    }
    // Checked after the marker, which is the more specific answer: an NPC
    // with nothing on offer has nothing to walk over for.
    const tooFar = interactOutOfReach(this.state, npcGuid);
    if (tooFar !== undefined) return { tooFar, hint: tooFarHint("questgiver", tooFar) };
    // The log as it stood when the hello went out: a single quest's
    // completion window for a quest already in it is a turn-in, not an offer.
    const inLogBefore = new Set(this.state.questLog.map((q) => q.questId));
    const npcKey = guidKey(npcGuid);
    // A questgiver game object (a wanted poster, a Candy Bucket) is asked
    // the way a client asks it: a right-click on it is CMSG_GAMEOBJ_USE, and
    // the questgiver case of GameObject::Use prepares and sends the same
    // quest menu a creature's hello does, with the same three answer shapes.
    // CMSG_QUESTGIVER_HELLO finds creatures only (GetNPCIfCanInteractWith),
    // so the hello on an object was dropped and every such call timed out.
    // Only the questgiver type is used: using any other object acts on it (a
    // door opens, a trap fires), which no question about quests should do.
    if (isQuestGiverObject(this.state, npcKey)) await this.action({ action: "interact", guid: npcKey });
    else await this.questList(npcGuid);
    const menu = await this
      .waitEvent(
        (e) =>
          (isEvent(e, "SMSG_QUESTGIVER_QUEST_LIST") ||
            isEvent(e, "SMSG_GOSSIP_MESSAGE") ||
            // A single-quest answer is matched on the NPC's guid as well:
            // turn-ins, quest-start items and raw calls produce the same
            // opcodes.
            (SINGLE_OFFER_OPCODES.has(e.opcode) &&
              !isDecodeError(e.data) &&
              guidKey((e.data as { guid: string }).guid) === npcKey)) &&
          !isDecodeError(e.data) &&
          (sinceSeq === undefined || e.seq > sinceSeq),
        {
          timeout,
          description:
            "the questgiver's answer (SMSG_QUESTGIVER_QUEST_LIST or SMSG_GOSSIP_MESSAGE, or for a single quest " +
            "its SMSG_QUESTGIVER_QUEST_DETAILS, _REQUEST_ITEMS or _OFFER_REWARD) — " +
            questgiverSilence(
              distance,
              "is not a questgiver, or has nothing for this character right now",
              'Use the search_reference tool for who offers the quest you are after; state.units({ questGiver: "available" }) lists every NPC in view with a quest on offer.',
              questgiverMarkerOf(this.state, npcGuid, "available"),
            ),
        },
      )
      .catch((e: unknown) => {
        throw withDistance(e, distance);
      });
    if (!SINGLE_OFFER_OPCODES.has(menu.opcode)) {
      return { quests: (menu.data as QuestGiverQuestListData | GossipMessageData).quests ?? [] };
    }
    // A questgiver with one quest in its menu answers with that quest's own
    // window. Details are an offer. A completion window is the turn-in of a
    // quest that was already in the log, or else a quest that completes on
    // the spot (auto-complete), which is an offer too.
    const single = menu.data as { questId: number; title: string };
    if (menu.opcode !== "SMSG_QUESTGIVER_QUEST_DETAILS" && inLogBefore.has(single.questId)) {
      return {
        nothing: undefined,
        hint:
          `the NPC answered with the turn-in window of quest ${single.questId} "${single.title}", which is in your ` +
          `quest log: that is the one quest it has for you, and it offers nothing new. ` +
          `turnInQuest(npc, ${single.questId}) hands it in once its objectives are done.`,
      };
    }
    const row: QuestOfferRow = {
      questId: single.questId,
      title: single.title,
      icon: menu.opcode === "SMSG_QUESTGIVER_QUEST_DETAILS" ? 2 : undefined,
      level: this.state.quests.get(single.questId)?.value.level,
    };
    return { quests: [row] };
  }

  /**
   * A quest this NPC no longer offers because showing it already took it.
   *
   * The core adds an auto-accept quest to the log on the packet that shows
   * its details — a hello answered with the one quest in the menu
   * (`Player::SendPreparedQuest`), or `CMSG_QUESTGIVER_QUERY_QUEST` — and
   * sends the details window at once, while the quest-log field waits for the
   * map's next object flush, which on a continent comes only every few world
   * ticks. Ask the NPC again inside that gap (`questsAvailableFrom`, then
   * `acceptQuestFrom` at once) and its menu no longer holds the quest, though
   * the log is about to. Live, at the orc, undead and draenei starts, that read
   * as `not_offered` with an empty menu.
   *
   * So when this NPC's own details window for this quest is in the buffer, the
   * log gets a short while to catch up, and the quest is returned if it lands.
   * Without that window nothing waits: a quest the NPC simply does not offer
   * is answered as fast as before.
   */
  private async questTakenByItsOwnOffer(
    npcGuid: GuidArg,
    questId: number,
    timeout: number,
  ): Promise<{ quest: QuestLogEntry; title: string } | undefined> {
    const npcKey = guidKey(npcGuid);
    const shown = this.events
      .recent()
      .findLast(
        (e) =>
          isEvent(e, "SMSG_QUESTGIVER_QUEST_DETAILS") &&
          !isDecodeError(e.data) &&
          (e.data as QuestGiverQuestDetailsData).questId === questId &&
          guidKey((e.data as QuestGiverQuestDetailsData).guid) === npcKey,
      );
    if (shown === undefined) return undefined;
    try {
      const quest = await this.waitForState(
        () => this.state.quest(questId),
        Math.min(QUEST_LOG_CATCH_UP_MS, timeout),
        `quest ${questId} to reach the quest log after its details window`,
      );
      return { quest, title: (shown.data as QuestGiverQuestDetailsData).title };
    } catch (e: unknown) {
      if (e instanceof EventTimeoutError) return undefined;
      throw e;
    }
  }

  /**
   * A reward window's choice list joined to the item tooltips. The module
   * fires the item queries as it decodes the window, so their answers trail
   * it by a round trip: wait for them a little (at most a second, inside the
   * caller's timeout), then report what has arrived — a missing tooltip is
   * `item: undefined`, never a guess.
   */
  private async rewardChoices(offer: QuestGiverOfferRewardData, timeout: number): Promise<QuestRewardChoice[]> {
    const ids = offer.choiceRewards.map((c) => c.itemId);
    await this.waitForState(
      () => (ids.every((id) => this.state.items.has(id)) ? true : undefined),
      Math.min(1000, timeout),
      "the reward items' tooltips",
    ).catch((e: unknown) => {
      if (!(e instanceof EventTimeoutError)) throw e;
    });
    return offer.choiceRewards.map((c, index) => {
      const item = this.state.items.get(c.itemId)?.value;
      return { index, itemId: c.itemId, count: c.count, name: item?.name, quality: item?.quality, item };
    });
  }

  /**
   * Ask a quest-start item for its quest: `CMSG_QUESTGIVER_QUERY_QUEST` with
   * the item's guid, answered by `SMSG_QUESTGIVER_QUEST_DETAILS`. The item's
   * own tooltip (`startQuest`) is checked first so a wrong quest id is refused
   * here rather than by the server's silence.
   */
  private async questDetailsFrom(
    itemGuid: string,
    questId: number,
    timeout: number,
    item: BagSlotItem,
  ): Promise<{ offer: QuestGiverQuestDetailsData; refused?: undefined } | { offer?: undefined; refused: number }> {
    const starts = questStartedBy(this.state, item);
    if (starts !== undefined && starts !== questId) {
      throw new TypeError(
        `acceptQuestFrom(itemGuid, questId): ${item.name ?? `item ${item.itemId}`} starts quest ${starts}, not ${questId} (its tooltip's startQuest)`,
      );
    }
    const sinceSeq = this.events.recent(1)[0]?.seq;
    await this.questDetails(itemGuid, questId);
    const offer = await this.waitEvent((e) => questOfferOrRefusal(e, questId, sinceSeq), {
      timeout,
      description:
        `the quest offer (SMSG_QUESTGIVER_QUEST_DETAILS for quest ${questId}, or SMSG_QUESTGIVER_QUEST_INVALID) from ` +
        `${item.name ?? `item ${item.itemId}`} — the server stays silent when the item does not start that quest`,
    });
    if (isEvent(offer, "SMSG_QUESTGIVER_QUEST_INVALID")) return { refused: (offer.data as QuestGiverQuestInvalidData).reason };
    return { offer: offer.data as QuestGiverQuestDetailsData };
  }


  /**
   * `face`, with the module's refusals swallowed.
   *
   * A real client faces its target continuously and simply cannot fail at it;
   * the module's `face` is a single opcode that the module rejects with `409
   * moving` while a move is running, and the character may also have died or
   * left the world between the decision and the call. None of those are worth
   * ending a fight over, so this is the one place the SDK drops a request
   * error on the floor — and it is why every re-face tick in `killTarget` goes
   * through here.
   */
  private async faceQuietly(point: { x: number; y: number }): Promise<void> {
    try {
      await this.face(point);
    } catch (e) {
      // Swallow ONLY the load-bearing refusals (409 while a move is active,
      // while stunned or feared, which a fight's next tick outlasts, or while in the
      // air): anything else — no_session, session_gone, transport loss —
      // must surface so a dead session fails the fight fast instead of
      // burning its timeout on invisible re-face ticks.
      if (e instanceof WrathRequestError && (e.code === "moving" || e.code === "stunned" || e.code === "no_control" || e.code === "falling")) return;
      throw e;
    }
  }

  /** The signal in force for a wait started now (see `ConnectOptions.signal`). */
  private currentSignal(): AbortSignal | undefined {
    return this.defaultSignal?.();
  }

  /**
   * How much of the caller's budget is left, per `ConnectOptions.deadline`.
   * Undefined when no budget is known — and never used to shorten, cap or
   * refuse anything: it only lets a `moveTo` result say the walk was longer
   * than the snippet that awaited it.
   */
  private remainingBudgetMs(): number | undefined {
    const at = this.deadlineAt?.();
    if (at === undefined || !Number.isFinite(at)) return undefined;
    const left = at - Date.now();
    // A deadline already past is not a budget of zero, it is a budget we do not
    // know: a background routine inherits the async context (and therefore the
    // deadline) of the snippet that launched it, and that snippet's clock ran
    // out long ago. Reporting zero there would append "this does not fit your
    // budget — use a background routine" to every leg of a walk already running
    // in one.
    return left > 0 ? left : undefined;
  }

  /** `events.waitFor` with the client's default signal threaded in. */
  private waitEvent(predicate: (event: StreamEvent) => boolean, options: WaitForOptions = {}): Promise<StreamEvent> {
    const signal = options.signal ?? this.currentSignal();
    return waitForInTurn.call(this.events, predicate, signal === undefined ? options : { ...options, signal });
  }

  /** Throw `EventAbortedError` if the default signal has already fired. */
  private throwIfAborted(waitingFor: string): void {
    const signal = this.currentSignal();
    if (signal?.aborted) throw new EventAbortedError(signal.reason, waitingFor);
  }

  /**
   * Wait until a predicate over the *state cache* holds. Checks immediately,
   * then re-checks on every event, which is exact because the cache is folded
   * before waiters run. Throws `EventTimeoutError` if it never holds.
   */
  private async waitForState<T>(
    read: () => T | undefined,
    timeout: number,
    description?: string,
  ): Promise<T> {
    const already = read();
    if (already !== undefined) return already;
    let hit: T | undefined;
    await this.waitEvent(
      () => {
        hit = read();
        return hit !== undefined;
      },
      {
        timeout,
        includeBuffered: false,
        description: description ?? "a state-cache condition to hold",
      },
    );
    return hit as T;
  }

  private async request<S extends z.ZodType>(
    method: string,
    path: string,
    body: unknown,
    schema: S,
  ): Promise<z.infer<S>> {
    if (schema === undefined || typeof (schema as { safeParse?: unknown }).safeParse !== "function") {
      throw new TypeError(
        `request(${method}, ${path}) needs a Zod schema as its 4th argument — ` +
          `prefer the typed methods on the client over calling request() directly`,
      );
    }
    const url = `${this.baseUrl}${path}`;
    let res: Response;
    try {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers["content-type"] = "application/json";
      if (this.#secret !== undefined) headers["authorization"] = `Bearer ${this.#secret}`;
      res = await this.#fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (cause) {
      throw new WrathTransportError(`${method} ${path} failed: ${String(cause)}`, {
        method,
        path,
        cause,
      });
    } finally {
      // Answered, either way: the caller crossed the event loop (turn.ts).
      noteRequest();
    }

    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (cause) {
      throw new WrathTransportError(
        `${method} ${path} returned HTTP ${res.status} with a non-JSON body`,
        { method, path, cause },
      );
    }

    if (!res.ok) {
      const err = errorBodySchema.safeParse(json);
      if (!err.success) {
        throw new WrathTransportError(
          `${method} ${path} returned HTTP ${res.status} with an unrecognised error body`,
          { method, path },
        );
      }
      throw new WrathRequestError(res.status, err.data);
    }

    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new WrathTransportError(
        `${method} ${path} response did not match the protocol: ${parsed.error.message}`,
        { method, path },
      );
    }
    return parsed.data;
  }
}

/**
 * WrathClient prototype members that are internal plumbing: private, or
 * operator-only. `generate-api-docs.ts` leaves them out of the model's
 * reference and fails on any member that is neither documented nor named here,
 * so every other member is the caller's surface.
 */
export const CLIENT_PLUMBING: ReadonlySet<string> = new Set([
  "askForNames",
  "askItemName",
  "gatherNode",
  "gatherSkillOf",
  "noteGoneNode",
  "openedWindow",
  "action",
  "select",
  "isSelected",
  "swing",
  // Operator-only (module/PROTOCOL.md "Authentication"): a snippet's own
  // credential is refused on these, so the model is not shown them.
  "lease",
  "releaseLease",
  "noteActionHint",
  "tallyActionHint",
  "rewordActionHint",
  "drainActionHints",
  "settledByDeath",
  "request",
  "postMoveTo",
  "watchAsyncMove",
  "moveRecipe",
  "opensUnstuckStretch",
  "asyncMoveRecipe",
  "isCorpse",
  "movedDied",
  "rangedAttackFor",
  "acceptQuestOnce",
  "withQuestAreas",
  "askQuestAreas",
  "sendQuestPoiQuery",
  "trackedCast",
  "dispatchCast",
  "castVerdict",
  "watchOwnJump",
  "castRefusal",
  "ownMoveSince",
  "recallMoveRejection",
  "waitOwnTeleportAck",
  "reclaimRefusal",
  "awaitAliveFields",
  "awaitAreaAfter",
  "reclaimReadyAt",
  "resolveGossipOption",
  "petGuidOrRefuse",
  "petCommand",
  "nameMailSenders",
  "arenaDeclined",
  "arenaAsk",
  "arenaPort",
  "nameAuctions",
  "auctioneer",
  "auctionList",
  "auctionCommand",
  "inAuctionTurn",
  "auctionSilence",
  "auctionDeclined",
  "placeBid",
  "questDetailsFrom",
  "rewardChoices",
  "petRefusal",
  "lootRollRefusal",
  "targetGuid",
  "isChest",
  "useKeyAt",
  "castAtDoor",
  "isDoorOrButton",
  "openingCastEnd",
  "openingAnswer",
  "inParty",
  "doorOrButtonState",
  "doorAfterUse",
  "noteLock",
  "useGameObject",
  "openChest",
  "emptyLootWindow",
  "useItemVerdict",
  "castAim",
  "openedItemLoot",
  "targetRef",
  "byName",
  "resolveRawGuids",
  "resolveTalent",
  "bankClosed",
  "bankerTooFar",
  "noBankItem",
  "petAction",
  "mailboxGuidOrThrow",
  "mailboxGuid",
  "mailboxTooFar",
  "noMailbox",
  "outOfReach",
  "waitMailResult",
  "bankMove",
  "sellAndConfirm",
  "questOffer",
  "questTakenByItsOwnOffer",
  "faceQuietly",
  "waitForState",
  "waitEvent",
  "currentSignal",
  "remainingBudgetMs",
  "throwIfAborted",
  "sleepAborting",
  "clientParityQueries",
  "fireAndForget",
  "flushStatusQueries",
  "forgetStatus",
  "trackQuestLog",
]);

// Every call on the caller's surface settles on a later turn of the event loop,
// as a real client's does, even when it was answered without sending anything
// (turn.ts). The plumbing keeps its own timing: the SDK's waits and requests
// run between a call's turns, not across them.
settleOnLaterTurns(
  WrathClient.prototype,
  Object.getOwnPropertyNames(WrathClient.prototype).filter((n) => n !== "constructor" && !CLIENT_PLUMBING.has(n)),
);

type ChatFields = Omit<ChatEntry, "seq" | "ts">;

function toChatEntry(seq: number, ts: number, d: ChatFields): ChatEntry {
  return {
    seq,
    ts,
    type: d.type,
    language: d.language,
    senderGuid: d.senderGuid,
    ...(d.senderName !== undefined ? { senderName: d.senderName } : {}),
    ...(d.receiverGuid !== undefined ? { receiverGuid: d.receiverGuid } : {}),
    ...(d.receiverName !== undefined ? { receiverName: d.receiverName } : {}),
    ...(d.channelName !== undefined ? { channelName: d.channelName } : {}),
    message: chatMessageAsShown(d.type, d.message, d.senderName),
    chatTag: d.chatTag,
    ...(d.achievementId !== undefined ? { achievementId: d.achievementId } : {}),
  };
}

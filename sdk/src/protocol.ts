/**
 * Wire protocol of mod-wrathbench, transcribed from module/PROTOCOL.md.
 *
 * This is the one external boundary in the SDK, so it is the one place Zod is
 * used (CLAUDE.md). Everything downstream of `parseEventFrame` / the response
 * parsers deals in plain TypeScript types.
 *
 * Two rules keep this file additive-friendly, because PROTOCOL.md is expected
 * to grow (update-object events, more actions):
 *   - every `data` shape is a *loose* object: unknown fields pass through
 *     instead of being stripped, so a module that starts sending more does not
 *     silently lose it on the way to the state cache;
 *   - an unknown opcode is not an error. It becomes an `UnknownEvent` with its
 *     `data` unvalidated, so an SDK built against today's whitelist keeps
 *     streaming when the whitelist widens.
 */

import { z } from "zod";

import { guidSchema, parseGuid } from "./guid";
import { withCastReason } from "./spell-cast-result";
import {
  buyBankSlotResultDataSchema,
  clientCooldownSchema,
  groupInviteDataSchema,
  groupListDataSchema,
  groupNameDataSchema,
  inventoryChangeFailureDataSchema,
  itemQueryResponseDataSchema,
  itemTextQueryResponseDataSchema,
  lootAllPassedDataSchema,
  lootMasterListDataSchema,
  lootRollDataSchema,
  lootRollWonDataSchema,
  lootStartRollDataSchema,
  battlefieldStatusDataSchema,
  battlegroundPlayerDataSchema,
  groupJoinedBattlegroundDataSchema,
  pvpLogDataSchema,
  auctionBidderNotificationDataSchema,
  auctionCommandResultDataSchema,
  auctionHelloDataSchema,
  auctionListDataSchema,
  auctionOwnerNotificationDataSchema,
  mailListResultDataSchema,
  pageTextQueryResponseDataSchema,
  partyCommandResultDataSchema,
  partyMemberStatsDataSchema,
  petActionFeedbackDataSchema,
  petCastFailedDataSchema,
  petNameInvalidDataSchema,
  petNameQueryResponseDataSchema,
  petSpellsDataSchema,
  petTameFailureDataSchema,
  readItemDataSchema,
  sendMailResultDataSchema,
  showFrameDataSchema,
  tradeStatusDataSchema,
  tradeStatusExtendedDataSchema,
} from "./protocol-social";

// Re-exported so `./protocol` still names every symbol it used to. `./guid`
// holds the guid primitives both halves need; `./protocol-social` holds the
// pets / group / mail / bank / trade / loot-roll / item-text schemas.
export * from "./guid";
export * from "./protocol-social";
export { spellCastResultName } from "./spell-cast-result";

// ---------------------------------------------------------------- primitives

/**
 * A move's correlation id. A per-session counter that cannot approach 2^53, so
 * unlike a guid it is a plain number on the wire; a string is tolerated.
 */
export const moveIdSchema = z
  .union([z.number(), z.string()])
  .transform((v, ctx): number => {
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n)) {
      ctx.addIssue({ code: "custom", message: `not a moveId: ${String(v)}` });
      return z.NEVER;
    }
    return n;
  });

/**
 * A position as the movement packets carry it: no map id, because no movement
 * or update block on the wire has one. Own map comes from
 * `SMSG_LOGIN_VERIFY_WORLD` and nowhere else.
 */
export const positionSchema = z.looseObject({
  x: z.number(),
  y: z.number(),
  z: z.number(),
  o: z.number(),
});
export type PositionData = z.infer<typeof positionSchema>;

// ------------------------------------------------------------ HTTP responses

/** `{ ok: false, error: "<code>", ... }` from any endpoint. */
export const errorBodySchema = z.looseObject({
  ok: z.literal(false),
  // Deliberately a bare string, not an enum: a new module error code must not
  // break parsing. Known codes are typed as a union in client.ts.
  error: z.string(),
});
export type ErrorBody = z.infer<typeof errorBodySchema>;

/** GET /health */
export const healthResponseSchema = z.looseObject({
  ok: z.literal(true),
  module: z.string(),
  worldStopped: z.boolean(),
  sessions: z.number(),
  droppedPackets: z.number(),
  droppedPacketsLive: z.number(),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

/** POST /session */
export const sessionResponseSchema = z.looseObject({
  ok: z.literal(true),
  account: z.string(),
  character: z.string(),
  guid: guidSchema,
  inWorld: z.boolean(),
});
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

/** POST /action */
export const actionResponseSchema = z.looseObject({
  ok: z.literal(true),
  action: z.string(),
});
export type ActionResponse = z.infer<typeof actionResponseSchema>;

/**
 * POST /action with `action: "move_to"`. The ack means "queued and pathing";
 * `moveId` ties the request to its terminal `WB_MOVE_RESULT` event.
 *
 * `moveId` is a counter, not a guid, so it stays a JSON number (PROTOCOL.md's
 * u64 note exempts it explicitly, and the module writes it with the numeric
 * `Add`). A numeric string is accepted anyway, so the SDK survives the module
 * ever tightening it to the guid convention.
 */
export const moveToResponseSchema = z.looseObject({
  ok: z.literal(true),
  action: z.string(),
  moveId: moveIdSchema,
  /**
   * The dispatched walk's route length in yards (3D), on a module that acks
   * after planning; absent on a move refused at planning or as `too_far`.
   * The ack's `etaMs` beside it is lifted off by the SDK (see `moveEtaMs`).
   */
  pathLength: z.number().optional(),
});
export type MoveToResponse = z.infer<typeof moveToResponseSchema>;

/** POST /action with `action: "face"`. Echoes the resolved absolute orientation. */
export const faceResponseSchema = z.looseObject({
  ok: z.literal(true),
  action: z.string(),
  orientation: z.number(),
});
export type FaceResponse = z.infer<typeof faceResponseSchema>;

/** POST /character-delete */
export const characterDeleteResponseSchema = z.looseObject({
  ok: z.literal(true),
  character: z.string(),
  deleted: z.boolean(),
});
export type CharacterDeleteResponse = z.infer<typeof characterDeleteResponseSchema>;

/** DELETE /session */
export const deleteSessionResponseSchema = z.looseObject({
  ok: z.literal(true),
});
export type DeleteSessionResponse = z.infer<typeof deleteSessionResponseSchema>;

/**
 * POST /lease (PROTOCOL.md, "Authentication"). Operator only: binds the token
 * to an account and issues the session secret the runner hands the snippet
 * child. `character` is present once a create under this token has bound one.
 */
export const leaseResponseSchema = z.looseObject({
  ok: z.literal(true),
  token: z.string(),
  account: z.string(),
  secret: z.string().min(32),
  character: z.string().optional(),
  /** The GM opt-in this lease carries; absent from a module that predates it. */
  allowGm: z.boolean().optional(),
});
export type LeaseResponse = z.infer<typeof leaseResponseSchema>;

/** DELETE /lease */
export const releaseLeaseResponseSchema = z.looseObject({
  ok: z.literal(true),
  token: z.string(),
  released: z.boolean(),
});
export type ReleaseLeaseResponse = z.infer<typeof releaseLeaseResponseSchema>;

// ------------------------------------------------------------ HTTP requests

/** POST /session body. */
export interface CreateSessionRequest {
  token: string;
  character: string;
  account?: string;
  race?: number;
  class?: number;
  gender?: number;
  /**
   * The GM opt-in (PROTOCOL.md, "POST /session"): `true` lets a GM account
   * in and passes chat the server would run as a command. Honoured from an
   * operator-class caller; a session-class create gets its lease's.
   */
  allowGm?: boolean;
}

/**
 * The targets a cast takes beyond a unit, on `cast_spell` and `use_item`: an
 * item the character holds (`TARGET_FLAG_ITEM`) and a point on the ground
 * (`TARGET_FLAG_DEST_LOCATION`, all three axes or none).
 */
export interface CastTargetFields {
  itemTargetGuid?: string;
  destX?: number;
  destY?: number;
  destZ?: number;
}

/**
 * POST /action body. The union widens as PROTOCOL.md grows, and `action` stays
 * the discriminant.
 *
 * `face` takes *either* an absolute `orientation` in radians or a point to turn
 * toward — never both — which is why it is two members rather than one with
 * three optional fields.
 */
export type ActionRequest =
  | { token: string; action: "say"; text: string }
  | { token: string; action: "move_to"; x: number; y: number; z: number; guid?: string }
  | { token: string; action: "stop" }
  | { token: string; action: "jump"; forward?: boolean }
  | { token: string; action: "face"; orientation: number }
  | { token: string; action: "face"; x: number; y: number }
  // quest/combat extension. Guids are decimal strings on the wire.
  | { token: string; action: "set_target"; guid: string }
  | { token: string; action: "clear_target" }
  | { token: string; action: "attack_start"; guid: string }
  | { token: string; action: "attack_stop" }
  | { token: string; action: "cast_spell"; spellId: number; targetGuid?: string } & CastTargetFields
  | { token: string; action: "cancel_cast"; spellId: number }
  | { token: string; action: "interact"; guid: string }
  | { token: string; action: "gossip_hello"; guid: string }
  | { token: string; action: "gossip_select"; guid: string; menuId: number; optionId: number; code?: string }
  | { token: string; action: "quest_list"; guid: string }
  | { token: string; action: "quest_details"; guid: string; questId: number }
  | { token: string; action: "quest_accept"; guid: string; questId: number }
  | { token: string; action: "quest_complete"; guid: string; questId: number }
  | { token: string; action: "quest_request_reward"; guid: string; questId: number }
  | { token: string; action: "quest_choose_reward"; guid: string; questId: number; rewardIndex: number }
  | { token: string; action: "quest_abandon"; questId: number }
  | { token: string; action: "quest_query"; questId: number }
  | { token: string; action: "questgiver_status_query"; guid: string }
  | { token: string; action: "questgiver_status_multiple_query" }
  | { token: string; action: "loot"; guid: string }
  | { token: string; action: "loot_all"; guid: string }
  | { token: string; action: "loot_item"; slot: number }
  | { token: string; action: "loot_money" }
  | { token: string; action: "loot_release"; guid: string }
  | { token: string; action: "vendor_list"; guid: string }
  | { token: string; action: "buy_item"; guid: string; itemId: number; slot: number; count?: number }
  | { token: string; action: "sell_item"; guid: string; itemGuid: string; count?: number }
  | { token: string; action: "repair_all"; guid: string }
  | { token: string; action: "equip_item"; bag: number; slot: number }
  | { token: string; action: "use_item"; bag: number; slot: number; targetGuid?: string; glyphSlot?: number } & CastTargetFields
  | { token: string; action: "destroy_item"; bag: number; slot: number; count?: number }
  // trainer extension
  | { token: string; action: "trainer_list"; guid: string }
  | { token: string; action: "trainer_buy_spell"; guid: string; spellId: number }
  | { token: string; action: "repop" }
  | { token: string; action: "reclaim_corpse"; guid?: string }
  | { token: string; action: "spirit_healer_activate"; guid: string }
  // spellbook/talent extension
  | { token: string; action: "learn_talent"; talentId: number; rank: number }
  | { token: string; action: "learn_preview_talents"; talents: readonly (readonly [number, number])[] }
  /** A client-local read: the class talent tree, answered as `WB_TALENT_TREE` (no packet sent). */
  | { token: string; action: "talent_tree" }
  // vehicles: the Leave Vehicle button and the vehicle frame's seat click. The
  // module picks the opcode by whether the character drives the vehicle
  // (`CMSG_DISMISS_CONTROLLED_VEHICLE` / `CMSG_CHANGE_SEATS_ON_CONTROLLED_VEHICLE`
  // carry the vehicle's MovementInfo) or rides it (`CMSG_REQUEST_VEHICLE_EXIT`
  // / `CMSG_REQUEST_VEHICLE_SWITCH_SEAT`).
  | { token: string; action: "vehicle_exit" }
  | { token: string; action: "vehicle_change_seat"; seat: number }
  /** The escape hatch: an allowlisted client opcode by name and its body as hex. */
  | { token: string; action: "raw"; opcode: string; payload: string };

// ------------------------------------------------------------ raw payloads

/**
 * One field of a raw-action payload (module/PROTOCOL.md "raw"). Integers are little-endian,
 * as on the 3.3.5a wire; `guid` is a plain u64 (given as the decimal string
 * every guid already is), `packedGuid` the client's compressed form, `cstring`
 * a NUL-terminated UTF-8 string, `bytes` pre-built hex.
 */
export const rawFieldSchema = z.union([
  z.strictObject({ u8: z.number().int().min(0).max(0xff) }),
  z.strictObject({ u16: z.number().int().min(0).max(0xffff) }),
  z.strictObject({ u32: z.number().int().min(0).max(0xffffffff) }),
  z.strictObject({ i32: z.number().int().min(-0x80000000).max(0x7fffffff) }),
  z.strictObject({ f32: z.number() }),
  z.strictObject({ u64: z.string().regex(/^\d+$/) }),
  z.strictObject({ guid: guidSchema }),
  z.strictObject({ packedGuid: guidSchema }),
  z.strictObject({ cstring: z.string() }),
  z.strictObject({ bytes: z.string().regex(/^([0-9a-fA-F]{2})*$/) }),
]);
export type RawField = z.input<typeof rawFieldSchema>;

/**
 * What `client.raw(opcode, payload)` accepts: a hex string, raw bytes, or a
 * list of typed fields the SDK packs. Validated here because the bytes go
 * straight into a server handler — a malformed payload must be rejected with
 * a reason, never sent and silently mis-parsed.
 */
export const rawPayloadSchema = z.union([
  z.string().regex(/^([0-9a-fA-F]{2})*$/, "hex string of whole bytes"),
  z.instanceof(Uint8Array),
  z.array(rawFieldSchema),
]);
export type RawPayload = z.input<typeof rawPayloadSchema>;

/** The opcode names the module's allowlist uses; the module is the authority on membership. */
/** `CMSG_*`, or a bidirectional `MSG_*` a client also sends (`MSG_TALENT_WIPE_CONFIRM`). */
export const rawOpcodeSchema = z.string().regex(/^C?MSG_[A-Z0-9_]+$/, "a CMSG_* (or MSG_*) opcode name");

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function le(value: bigint, width: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < width; ++i) out.push(Number((value >> BigInt(8 * i)) & 0xffn));
  return out;
}

/** Pack an already-validated payload into the hex string the module takes. */
export function encodeRawPayload(payload: z.output<typeof rawPayloadSchema>): string {
  if (typeof payload === "string") return payload.toLowerCase();
  if (payload instanceof Uint8Array) return hex(payload);
  const bytes: number[] = [];
  for (const f of payload) {
    if ("u8" in f) bytes.push(f.u8);
    else if ("u16" in f) bytes.push(...le(BigInt(f.u16), 2));
    else if ("u32" in f) bytes.push(...le(BigInt(f.u32), 4));
    else if ("i32" in f) bytes.push(...le(BigInt(f.i32 >>> 0), 4));
    else if ("f32" in f) {
      const dv = new DataView(new ArrayBuffer(4));
      dv.setFloat32(0, f.f32, true);
      bytes.push(...new Uint8Array(dv.buffer));
    } else if ("u64" in f) bytes.push(...le(BigInt(f.u64), 8));
    else if ("guid" in f) bytes.push(...le(parseGuid(f.guid), 8));
    else if ("packedGuid" in f) {
      const g = parseGuid(f.packedGuid);
      let mask = 0;
      const tail: number[] = [];
      for (let i = 0; i < 8; ++i) {
        const b = Number((g >> BigInt(8 * i)) & 0xffn);
        if (b !== 0) {
          mask |= 1 << i;
          tail.push(b);
        }
      }
      bytes.push(mask, ...tail);
    } else if ("cstring" in f) bytes.push(...new TextEncoder().encode(f.cstring), 0);
    else if ("bytes" in f) bytes.push(...Uint8Array.from(Buffer.from(f.bytes, "hex")));
  }
  return hex(Uint8Array.from(bytes));
}

/**
 * POST /character-delete body. Not session-scoped: the module stands up its own
 * parked session for the delete (module/PROTOCOL.md), so `token` is a throwaway for this
 * one operation's audit log, never the live session's token.
 */
export interface CharacterDeleteRequest {
  token: string;
  character: string;
  account?: string;
}

/** DELETE /session body. */
export interface DeleteSessionRequest {
  token: string;
}

// ------------------------------------------------------------- event frames

/**
 * Emitted in place of the decoded fields when the module could not decode a
 * whitelisted packet. The event is still delivered so the drop is visible.
 */
export const decodeErrorSchema = z.looseObject({ decodeError: z.literal(true) });
export type DecodeErrorData = z.infer<typeof decodeErrorSchema>;

export const authResponseDataSchema = z.looseObject({ code: z.number() });
export type AuthResponseData = z.infer<typeof authResponseDataSchema>;

export const charEnumEntrySchema = z.looseObject({
  guid: guidSchema,
  name: z.string(),
  race: z.number(),
  class: z.number(),
  gender: z.number(),
  level: z.number(),
});
export type CharEnumEntry = z.infer<typeof charEnumEntrySchema>;

export const charEnumDataSchema = z.looseObject({
  count: z.number(),
  characters: z.array(charEnumEntrySchema),
});
export type CharEnumData = z.infer<typeof charEnumDataSchema>;

export const charCreateDataSchema = z.looseObject({ result: z.number() });
export type CharCreateData = z.infer<typeof charCreateDataSchema>;

export const characterLoginFailedDataSchema = z.looseObject({ reason: z.number() });
export type CharacterLoginFailedData = z.infer<typeof characterLoginFailedDataSchema>;

export const loginVerifyWorldDataSchema = z.looseObject({
  map: z.number(),
  x: z.number(),
  y: z.number(),
  z: z.number(),
  o: z.number(),
});
export type LoginVerifyWorldData = z.infer<typeof loginVerifyWorldDataSchema>;

/**
 * Synthetic module event: emitted as the first frame when a WebSocket attaches
 * to a session whose character is already in world (reattach after a dropped
 * socket, a restarted sandbox, a resumed run). Carries only what
 * SMSG_LOGIN_VERIFY_WORLD plus the session response would have carried at
 * real login. `replay: true` says the module is about to replay what a
 * connected client holds — own create block with every item, own auras, the
 * login packets, a create block for everything in view — ending with
 * `WB_REPLAY_DONE` (module/PROTOCOL.md, "/events"); a same-token
 * `createSession` emits the frame without it.
 */
export const sessionStateDataSchema = z.looseObject({
  character: z.string(),
  guid: guidSchema,
  inWorld: z.boolean(),
  map: z.number(),
  x: z.number(),
  y: z.number(),
  z: z.number(),
  o: z.number(),
  level: z.number(),
  mapName: z.string().optional(),
  instanceType: z.number().optional(),
  zoneId: z.number().optional(),
  zoneName: z.string().optional(),
  areaId: z.number().optional(),
  areaName: z.string().optional(),
  replay: z.boolean().optional(),
});
export type SessionStateData = z.infer<typeof sessionStateDataSchema>;

/**
 * Synthetic module event closing a reattach replay (the one a
 * `WB_SESSION_STATE` with `replay: true` opened): `objects` is how many
 * objects in view were restated, the character and its items aside. It
 * carries no game state of its own; it is the mark a consumer waits on
 * before reading a cache the replay just filled.
 */
export const replayDoneDataSchema = z.looseObject({
  objects: z.number(),
});
export type ReplayDoneData = z.infer<typeof replayDoneDataSchema>;

/**
 * Synthetic module event: the map-transition portals in view (PROTOCOL.md,
 * `WB_PORTALS`) — each one's `AreaTrigger.dbc` centre and the map it leads
 * to, with that map's `Map.dbc` name and `InstanceType` code when the module
 * has the row. The whole current set on each change; `[]` when none is left.
 */
export const portalsDataSchema = z.looseObject({
  mapId: z.number(),
  portals: z.array(
    z.looseObject({
      triggerId: z.number(),
      x: z.number(),
      y: z.number(),
      z: z.number(),
      toMap: z.number(),
      toMapName: z.string().optional(),
      toInstanceType: z.number().optional(),
    }),
  ),
});
export type PortalsData = z.infer<typeof portalsDataSchema>;

/**
 * Synthetic module event: the zone/subzone the character is in, on login and
 * on every change. Ids are the pair the server derives from the same terrain
 * data a client computes its own from; names are the client's AreaTable.dbc.
 * `mapName` and `instanceType` are the client's Map.dbc row for `mapId`
 * (`InstanceType` 0 none, 1 party, 2 raid, 3 pvp, 4 arena), both absent when
 * the module has no row for the map — or predates the fields.
 */
export const areaDataSchema = z.looseObject({
  mapId: z.number(),
  mapName: z.string().optional(),
  instanceType: z.number().optional(),
  zoneId: z.number(),
  zoneName: z.string(),
  areaId: z.number(),
  areaName: z.string(),
});
export type AreaData = z.infer<typeof areaDataSchema>;

export const motdDataSchema = z.looseObject({
  lineCount: z.number(),
  lines: z.array(z.string()),
});
export type MotdData = z.infer<typeof motdDataSchema>;

export const notificationDataSchema = z.looseObject({ text: z.string() });
export type NotificationData = z.infer<typeof notificationDataSchema>;

/** Chat to a named player found nobody by that name online: the name as it was sent. */
export const chatPlayerNotFoundDataSchema = z.looseObject({ name: z.string() });
export type ChatPlayerNotFoundData = z.infer<typeof chatPlayerNotFoundDataSchema>;

/**
 * `SMSG_EMOTE`: a unit's one-shot emote, creature or player, to everyone in
 * range. `emoteId` is the animation id the client plays.
 */
export const emoteDataSchema = z.looseObject({
  guid: guidSchema,
  emoteId: z.number(),
});
export type EmoteData = z.infer<typeof emoteDataSchema>;

/**
 * `SMSG_TEXT_EMOTE`: a player's text emote ("/wave") as the players in range
 * read it, the emoter included. `textEmote` is the client's `EmotesText` row
 * id, `emoteNum` the number the emoter's client sent, `targetName` the
 * target's name as the packet carries it (empty when none).
 */
export const textEmoteDataSchema = z.looseObject({
  guid: guidSchema,
  textEmote: z.number(),
  emoteNum: z.number(),
  targetName: z.string(),
});
export type TextEmoteData = z.infer<typeof textEmoteDataSchema>;

/**
 * `SMSG_CHANNEL_NOTIFY`: a channel notice. `type` is the core's `ChatNotify`:
 * 0 joined, 1 left, 2 you joined, 3 you left, 4 wrong password, 5 not a
 * member, 6 not a moderator, 7 password changed, 8 owner changed, 9 player not
 * found, 10 not the owner, 11 channel owner, 12 mode change, 13/14
 * announcements on/off, 15/16 moderation on/off, 17 muted, 18 kicked, 19
 * banned (you), 20 player banned, 21 player unbanned, 22 player not banned,
 * 23 already a member, 24 invite, 25 invite wrong faction, 26 wrong faction,
 * 27 invalid name, 28 not moderated, 29 player invited, 30 invite banned, 31
 * throttled, 32 not in area, 33 not in LFG, 34/35 voice on/off. The tail is
 * what that type carries: `guid` (and `byGuid` for kicked, banned and
 * unbanned) or `playerName`; a join's `flags` and `channelId`; a leave's
 * `channelId` and `constant`; a mode change's `guid`, `oldFlags` and `flags`.
 */
export const channelNotifyDataSchema = z.looseObject({
  type: z.number(),
  channel: z.string(),
  guid: guidSchema.optional(),
  byGuid: guidSchema.optional(),
  playerName: z.string().optional(),
  flags: z.number().optional(),
  oldFlags: z.number().optional(),
  channelId: z.number().optional(),
  constant: z.boolean().optional(),
});
export type ChannelNotifyData = z.infer<typeof channelNotifyDataSchema>;

export const nameQueryResponseDataSchema = z.looseObject({
  guid: guidSchema,
  found: z.boolean(),
  name: z.string().optional(),
});
export type NameQueryResponseData = z.infer<typeof nameQueryResponseDataSchema>;

/**
 * `SMSG_MESSAGECHAT`, decoded per chat type the way the core builds it
 * (PROTOCOL.md). The header is shared; the optional fields are what the type's
 * layout carried: creature speech (`CHAT_MSG_MONSTER_*`, raid boss lines) names
 * its speaker in the packet, a channel line names its channel, and the
 * achievement broadcast trails an achievement id.
 */
export const messageChatDataSchema = z.looseObject({
  type: z.number(),
  language: z.number(),
  senderGuid: guidSchema,
  /** The speaker's name, when the layout carries one (creature speech, foreign whispers). */
  senderName: z.string().optional(),
  /** The addressed unit, when the packet named one (non-zero). */
  receiverGuid: guidSchema.optional(),
  /** The addressed unit's name, when the layout carries one (a non-player receiver). */
  receiverName: z.string().optional(),
  /** `CHAT_MSG_CHANNEL` only. */
  channelName: z.string().optional(),
  message: z.string(),
  chatTag: z.number(),
  /** `CHAT_MSG_ACHIEVEMENT` / `CHAT_MSG_GUILD_ACHIEVEMENT` only. */
  achievementId: z.number().optional(),
});
export type MessageChatData = z.infer<typeof messageChatDataSchema>;

// ------------------------------------------- movement / observation extension

/**
 * The whitelisted update fields, decoded by name (PROTOCOL.md
 * "`SMSG_UPDATE_OBJECT.objects[]` shapes"). Every one is optional: a `values`
 * delta carries only what changed, and a block for an object the module never
 * saw a `create` for carries no named fields at all.
 *
 * The object is *loose*, so a field the module starts serving before this file
 * knows about it survives to the state cache as an unvalidated extra rather
 * than being stripped.
 *
 * The quest/combat extension's two *indexed* field families are deliberately
 * left to that passthrough rather than spelled out: `quest<0-24><Id|State|
 * CountsLo|CountsHi|Time>` and `invSlot<0-149><Lo|Hi>` are 425 keys
 * whose consumers are the state cache's quest-log and inventory folds and the
 * runner's trace recorder, which read them by name out of the field record.
 * Enumerating them here would buy a typed `fields.quest3Id` nobody wants and
 * 425 lines of schema to keep in step with the module.
 */
export const updateFieldsSchema = z.looseObject({
  // all objects
  entry: z.number().optional(),
  scale: z.number().optional(),
  // units and players
  health: z.number().optional(),
  maxHealth: z.number().optional(),
  power1: z.number().optional(),
  power2: z.number().optional(),
  power3: z.number().optional(),
  power4: z.number().optional(),
  power5: z.number().optional(),
  power6: z.number().optional(),
  power7: z.number().optional(),
  maxPower1: z.number().optional(),
  maxPower2: z.number().optional(),
  maxPower3: z.number().optional(),
  maxPower4: z.number().optional(),
  maxPower5: z.number().optional(),
  maxPower6: z.number().optional(),
  maxPower7: z.number().optional(),
  level: z.number().optional(),
  faction: z.number().optional(),
  unitFlags: z.number().optional(),
  /**
   * `UNIT_FLAG_TAXI_FLIGHT` read off `unitFlags` by the module and named
   * (PROTOCOL.md). Served alongside `unitFlags`, never instead of it;
   * the state cache derives `self.taxiFlight` from the bit itself, so this is
   * here for the schema to be a full account of what the module sends.
   */
  taxiFlight: z.boolean().optional(),
  displayId: z.number().optional(),
  dynamicFlags: z.number().optional(),
  npcFlags: z.number().optional(),
  targetGuid: guidSchema.optional(),
  /**
   * Who a unit belongs to: a pet's master is `summonedByGuid` /
   * `createdByGuid`, a mind-controlled unit's is `charmedByGuid`; `petNumber`
   * is the number a client keys the pet's name query on (0 on non-pets).
   */
  summonedByGuid: guidSchema.optional(),
  createdByGuid: guidSchema.optional(),
  charmedByGuid: guidSchema.optional(),
  petNumber: z.number().optional(),
  /** Corpses: the player whose corpse or bones this is (`CORPSE_FIELD_OWNER`). */
  corpseOwnerGuid: guidSchema.optional(),
  /** Corpses: `CORPSE_FIELD_FLAGS`, raw; bit 0x01 (`CORPSE_FLAG_BONES`) marks bones. */
  corpseFlags: z.number().optional(),
  race: z.number().optional(),
  class: z.number().optional(),
  gender: z.number().optional(),
  powerType: z.number().optional(),
  // players
  playerFlags: z.number().optional(),
  /** Byte 1 of `UNIT_FIELD_BYTES_2`: 0x01 PvP, 0x04 free-for-all, 0x08 sanctuary. */
  pvpFlags: z.number().optional(),
  /** The side in an arena match: 1 gold, 0 green, and 0 outside one. */
  arenaFaction: z.number().optional(),
  // players, self only (the server marks these PRIVATE)
  money: z.number().optional(),
  xp: z.number().optional(),
  nextLevelXp: z.number().optional(),
  // items and containers
  stackCount: z.number().optional(),
  durability: z.number().optional(),
  maxDurability: z.number().optional(),
  itemFlags: z.number().optional(),
  ownerLo: z.number().optional(),
  ownerHi: z.number().optional(),
  containedLo: z.number().optional(),
  containedHi: z.number().optional(),
  /**
   * An item's random property (`ITEM_FIELD_RANDOM_PROPERTIES_ID`, signed:
   * positive an ItemRandomProperties row, negative a negated ItemRandomSuffix
   * row), with the client's own reading of it beside the id — `suffixName`
   * ("of the Bear") and, for a suffix, `suffixAlloc0..4`, the per-slot
   * allocation the stat amounts scale by. `propertySeed` is the suffix factor
   * the core keeps in `ITEM_FIELD_PROPERTY_SEED`. The twelve enchantment slots
   * ride as `enchant<n>Id` / `enchant<n>Duration` / `enchant<n>Charges`
   * (n 0-11; a random property's are 7-11), each non-zero id with its
   * SpellItemEnchantment row beside it — `enchant<n>Effect<i>Type` /
   * `Amount` / `Arg` (i 0-2) and `enchant<n>Text` — as dynamic keys the
   * loose schema passes through. The cache folds them (`randomPropertyOf`).
   */
  randomPropertyId: z.number().optional(),
  propertySeed: z.number().optional(),
  suffixName: z.string().optional(),
  // game objects
  goDisplayId: z.number().optional(),
  goFlags: z.number().optional(),
  goFaction: z.number().optional(),
  goLevel: z.number().optional(),
  goState: z.number().optional(),
  goType: z.number().optional(),
});
export type UpdateFields = z.infer<typeof updateFieldsSchema>;

/**
 * The nine movement speeds a living block carries (`Object::BuildMovementUpdate`),
 * served on our own block: yards per second, and radians per second for the
 * turn and pitch rates.
 */
export const movementSpeedsSchema = z.looseObject({
  walk: z.number(),
  run: z.number(),
  runBack: z.number(),
  swim: z.number(),
  swimBack: z.number(),
  flight: z.number(),
  flightBack: z.number(),
  turnRate: z.number(),
  pitchRate: z.number(),
});
export type MovementSpeeds = z.infer<typeof movementSpeedsSchema>;

/**
 * A full object on first sight. `pos` is present only when the packet carried a
 * position block (LIVING / POSITION / STATIONARY_POSITION); `moveFlags` and
 * `runSpeed` only for living objects; `self` only on our own block.
 */
export const createBlockSchema = z.looseObject({
  update: z.literal("create"),
  guid: guidSchema,
  objectType: z.string(),
  self: z.boolean().optional(),
  moveFlags: z.number().optional(),
  runSpeed: z.number().optional(),
  /** Our own living block only: every speed the character moves at. */
  speeds: movementSpeedsSchema.optional(),
  pos: positionSchema.optional(),
  targetGuid: guidSchema.optional(),
  /** Transports only: ms into the `TransportAnimation.dbc` period when the block was built. */
  pathProgress: z.number().optional(),
  fields: updateFieldsSchema.optional(),
});

/** Sparse field delta for an object already in view. */
export const valuesBlockSchema = z.looseObject({
  update: z.literal("values"),
  guid: guidSchema,
  fields: updateFieldsSchema.optional(),
});

/** Movement-only block: same movement payload a create block carries. */
export const movementBlockSchema = z.looseObject({
  update: z.literal("movement"),
  guid: guidSchema,
  moveFlags: z.number().optional(),
  runSpeed: z.number().optional(),
  speeds: movementSpeedsSchema.optional(),
  pos: positionSchema.optional(),
  targetGuid: guidSchema.optional(),
});

/**
 * `outOfRange` — the objects left update range. `near` shares the shape and is
 * the *opposite* claim (NEAR_OBJECTS); see the note in state.ts on why only one
 * of the two prunes.
 */
export const guidListBlockSchema = z.looseObject({
  update: z.enum(["outOfRange", "near"]),
  guids: z.array(guidSchema),
});

/** A block kind added after this SDK revision. Kept, not dropped. */
export const unknownBlockSchema = z.looseObject({ update: z.string() });

export const updateBlockSchema = z.union([
  createBlockSchema,
  valuesBlockSchema,
  movementBlockSchema,
  guidListBlockSchema,
  unknownBlockSchema,
]);
export type UpdateBlock = z.infer<typeof updateBlockSchema>;
export type CreateBlock = z.infer<typeof createBlockSchema>;
export type ValuesBlock = z.infer<typeof valuesBlockSchema>;
export type MovementBlock = z.infer<typeof movementBlockSchema>;
export type GuidListBlock = z.infer<typeof guidListBlockSchema>;

export const updateObjectDataSchema = z.looseObject({
  blocks: z.number(),
  objects: z.array(updateBlockSchema),
});
export type UpdateObjectData = z.infer<typeof updateObjectDataSchema>;

export const destroyObjectDataSchema = z.looseObject({
  guid: guidSchema,
  onDeath: z.boolean(),
});
export type DestroyObjectData = z.infer<typeof destroyObjectDataSchema>;

/** `found: false` carries the entry and nothing else. */
export const creatureQueryResponseDataSchema = z.looseObject({
  entry: z.number(),
  found: z.boolean(),
  name: z.string().optional(),
  subname: z.string().optional(),
  type: z.number().optional(),
  rank: z.number().optional(),
});
export type CreatureQueryResponseData = z.infer<typeof creatureQueryResponseDataSchema>;

/**
 * The answer to the `CMSG_GAMEOBJECT_QUERY` the module fires on first sight of
 * a game object entry, exactly as it does for creatures. `type` is the core's
 * `GameobjectTypes` value; `found: false` carries the entry and nothing else.
 */
export const gameObjectQueryResponseDataSchema = z.looseObject({
  entry: z.number(),
  found: z.boolean(),
  name: z.string().optional(),
  type: z.number().optional(),
  displayId: z.number().optional(),
  castBarCaption: z.string().optional(),
  /** The template's 24 raw data fields, their meaning the type's (a door's auto-close ms at index 2). */
  data: z.array(z.number()).optional(),
  /** The skills the template's lock asks (Lock.dbc): a herb's, a vein's, a lockpick's. */
  lockSkills: z.array(z.looseObject({ skillId: z.number(), name: z.string().optional(), value: z.number() })).optional(),
});
export type GameObjectQueryResponseData = z.infer<typeof gameObjectQueryResponseDataSchema>;

/** Movement of another nearby unit or player, relayed by the server. */
export const moveUpdateDataSchema = z.looseObject({
  guid: guidSchema,
  flags: z.number(),
  pos: positionSchema,
});
export type MoveUpdateData = z.infer<typeof moveUpdateDataSchema>;

/**
 * The observed `MSG_MOVE_*` opcode names, exactly the closed set the module's
 * `MoveOpcodeName` can produce — including the bare `MSG_MOVE` it falls back to
 * for a whitelisted opcode it has no name for. All share one `data` shape.
 */
export const MOVE_OPCODES = [
  "MSG_MOVE_START_FORWARD",
  "MSG_MOVE_START_BACKWARD",
  "MSG_MOVE_STOP",
  "MSG_MOVE_START_STRAFE_LEFT",
  "MSG_MOVE_START_STRAFE_RIGHT",
  "MSG_MOVE_STOP_STRAFE",
  "MSG_MOVE_JUMP",
  "MSG_MOVE_START_TURN_LEFT",
  "MSG_MOVE_START_TURN_RIGHT",
  "MSG_MOVE_STOP_TURN",
  "MSG_MOVE_SET_FACING",
  "MSG_MOVE_HEARTBEAT",
  "MSG_MOVE_FALL_LAND",
  "MSG_MOVE_START_SWIM",
  "MSG_MOVE_STOP_SWIM",
  "MSG_MOVE_SET_RUN_MODE",
  "MSG_MOVE_SET_WALK_MODE",
  // Another unit's same-map teleport (a blink, a port): `pos` is where it arrived.
  "MSG_MOVE_TELEPORT",
  // The one entry about self: the server's side of a same-map teleport
  // (Hearthstone, graveyard port). `guid` is our own, `pos` the arrival point.
  "MSG_MOVE_TELEPORT_ACK",
  "MSG_MOVE",
] as const;
export type MoveOpcode = (typeof MOVE_OPCODES)[number];

/**
 * Terminal statuses of a `move_to`, from PROTOCOL.md. The former
 * undifferentiated `no_path` is gone.
 */
export const MOVE_STATUSES = [
  "arrived",
  "too_far",
  "no_mesh",
  "target_off_mesh",
  "start_off_mesh",
  "path_incomplete",
  "drop",
  "transferred",
  "teleported",
  "interrupted",
  "stopped",
  "superseded",
  "rooted",
  "stunned",
  "falling",
  "cannot_fly",
  "knocked_back",
  "controlling",
  "no_control",
] as const;
export type KnownMoveStatus = (typeof MOVE_STATUSES)[number];
/** Widened, so a status this revision does not know still parses. */
export type MoveStatus = KnownMoveStatus | (string & {});

/** Module-synthesized: the movement engine's interpolated own position. */
export const moveProgressDataSchema = z.looseObject({
  moveId: moveIdSchema,
  pos: positionSchema,
  /** The length in yards of the route this move walks (the module's resolved polyline); absent from an older module. */
  pathLength: z.number().optional(),
  /**
   * The unit this walk drives when it is not the character: the vehicle or
   * possessed unit the client moves (`state.self.control`). `pos` is then
   * that unit's. Absent on the character's own walk.
   */
  mover: guidSchema.optional(),
  /** The leg is flown (a flying mover: a straight line at flight speed), not walked over the mesh. */
  flight: z.boolean().optional(),
});
export type MoveProgressData = z.infer<typeof moveProgressDataSchema>;

/**
 * Module-synthesized terminal event of a `move_to`. `pos` is read back from the
 * live character, so an `arrived` is proof the server accepted the movement.
 */
export const moveResultDataSchema = z.looseObject({
  moveId: moveIdSchema,
  // Deliberately a bare string: a new status must widen the type, not break
  // parsing (same reasoning as `errorBodySchema.error`).
  status: z.string(),
  pos: positionSchema,
  /** `arrived` only: the ground z the mesh walked to when the request's z was off by >1y. */
  meshZ: z.number().optional(),
  /** A move that was dispatched and walked: the length in yards of its route, as on `WB_MOVE_PROGRESS`. */
  pathLength: z.number().optional(),
  /** `path_incomplete`: how far the mesh could get toward the request; `drop`: the ledge edge. */
  reachedPos: z.looseObject({ x: z.number(), y: z.number(), z: z.number() }).optional(),
  /**
   * `path_incomplete` only, when a door the server holds shut stands across
   * the route: that door (its guid, entry and position), and `reachedPos` is
   * where the walk stops short of it. Absent from a module that predates it.
   */
  door: z
    .looseObject({
      guid: guidSchema,
      entry: z.number(),
      x: z.number(),
      y: z.number(),
      z: z.number(),
      /** Who summoned it (`OBJECT_FIELD_CREATED_BY`, as every client in range is sent it), only when someone did: absent for a door of the map. */
      createdByGuid: guidSchema.optional(),
    })
    .optional(),
  /** `drop` only: the signed vertical step the route would have taken past `reachedPos`. */
  dz: z.number().optional(),
  /** `drop` only: the requested point, echoed. */
  target: z.looseObject({ x: z.number(), y: z.number(), z: z.number() }).optional(),
  /** `drop` only, when non-zero: the character's own fall-height reduction (Safe Fall), in yards. */
  safeFall: z.number().optional(),
  /**
   * `drop` only, when the step's foot lies under the ground at its x,y: the
   * surface it is under (a foot in or on water is never under it). Such a
   * step is refused forced or not (no client falls through terrain); a z
   * asked for below the surface was a guess, and one on the surface means the
   * mesh's route ends under a structure whatever z is asked for.
   */
  surfaceZ: z.number().optional(),
  /**
   * `target_off_mesh` only: the walkable mesh point nearest the request within
   * 20y, or `null` when none is. Absent from a module that predates it.
   */
  nearest: z.looseObject({ x: z.number(), y: z.number(), z: z.number() }).nullable().optional(),
  /** Present when the character ended the move aboard a transport the server is carrying it on. */
  onTransport: z.looseObject({ guid: guidSchema, entry: z.number() }).optional(),
  /**
   * The unit this move drove, or was asked to drive, when it is not the
   * character (`state.self.control`): `pos` is that unit's. On `controlling`
   * it is the unit the server holds as the mover and the walker cannot
   * reach.
   */
  mover: guidSchema.optional(),
  /** The leg was flown: a flying mover's straight line, judged against the client's own geometry. */
  flight: z.boolean().optional(),
  /**
   * The character's own move only (absent beside `mover`, and after a
   * port): whether the character swims, the swim flag its own movement
   * packets carry at the verdict. Absent from a module that predates it.
   */
  swimming: z.boolean().optional(),
  /**
   * `path_incomplete` only: a move to or from a point under the surface of
   * water was refused at planning because its straight swim line through
   * open water is clear only as far as `reachedPos`, or a flown line was,
   * with `reachedPos` in the water where the flight swims. Absent from a
   * module that predates it.
   */
  swim: z.boolean().optional(),
});
export type MoveResultData = z.infer<typeof moveResultDataSchema>;

/**
 * Module-synthesized: own position while riding a transport and not walking.
 * The server tells a client nothing here (the client animates the transport
 * itself), so this is the riding counterpart of `WB_MOVE_PROGRESS`.
 */
export const rideProgressDataSchema = z.looseObject({
  transportGuid: guidSchema,
  transportEntry: z.number(),
  pos: positionSchema,
});
export type RideProgressData = z.infer<typeof rideProgressDataSchema>;

/**
 * Module-synthesized: a movement packet the module sent for the character
 * outside any `move_to`, as a client's own physics would: the drop from a
 * taxi flight's last spline point (`fromZ`) to the ground under it (`pos`),
 * sent as `MSG_MOVE_FALL_LAND` the tick the flight flag clears
 * (`cause: "taxi_landing"`), and the landing of an arc: a jump
 * (`cause: "jump"`), a knockback (`"knockback"`), or a fall from the air
 * after the server took the ability to fly away mid-air (`"fall"`); `fromZ`
 * the height it left from, `MSG_MOVE_START_SWIM` when it came down in deep
 * water. `pos` is where the character is after landing.
 */
export const selfMoveDataSchema = z.looseObject({
  opcode: z.string(),
  cause: z.string(),
  pos: positionSchema,
  fromZ: z.number().optional(),
});
export type SelfMoveData = z.infer<typeof selfMoveDataSchema>;

/**
 * Module-synthesized: the flight state this client holds. `canFly` is the
 * server's word (`SMSG_MOVE_SET_CAN_FLY` / `_UNSET_` for our own guid: a
 * flying mount where flying is allowed, a flight form); `airborne` is our
 * body in the air after a flight that ended there, hovering (never in water:
 * a flight that enters water swims). Sent when either
 * changes, at every new world and in the reattach replay.
 */
export const flightStateDataSchema = z.looseObject({
  canFly: z.boolean(),
  airborne: z.boolean(),
});
export type FlightStateData = z.infer<typeof flightStateDataSchema>;

/**
 * Module-synthesized: where a transport the session has been sent (a tram
 * car, a boat) is right now, at most once a second, while it is within the
 * map's visibility range of the character (the core's
 * `Visibility.Distance.*`: 100y on a continent, 170y in an instance, by
 * default) or carrying it. A client animates the car itself from
 * `TransportAnimation.dbc` and the clock its create block carried; the module
 * reports the same animation's result. `docked` is whether the keyframe
 * segment the clock is on has no displacement — the car is dwelling at a
 * platform; absent for transports without an animation path. A car leaving
 * the range gets one last report with `inRange: false` and no `docked`, and
 * none after it until it is back in range.
 */
export const transportProgressDataSchema = z.looseObject({
  guid: guidSchema,
  entry: z.number(),
  pos: positionSchema,
  progressMs: z.number(),
  periodMs: z.number().optional(),
  docked: z.boolean().optional(),
  inRange: z.boolean().optional(),
});
export type TransportProgressData = z.infer<typeof transportProgressDataSchema>;

// ---------------------------------------------------------- map transfers
//
// Navigation. `SMSG_NEW_WORLD` is the only map id a client
// receives after login, so state.ts keys self position's `map` on it.

export const transferPendingDataSchema = z.looseObject({
  map: z.number(),
  transportEntry: z.number().optional(),
  oldMap: z.number().optional(),
});
export type TransferPendingData = z.infer<typeof transferPendingDataSchema>;

export const newWorldDataSchema = z.looseObject({
  map: z.number(),
  x: z.number(),
  y: z.number(),
  z: z.number(),
  o: z.number(),
});
export type NewWorldData = z.infer<typeof newWorldDataSchema>;

export const transferAbortedDataSchema = z.looseObject({
  map: z.number(),
  reason: z.number(),
  arg: z.number().optional(),
});
export type TransferAbortedData = z.infer<typeof transferAbortedDataSchema>;

/**
 * A portal's refusal in words (`WorldSession::SendAreaTriggerMessage`): a
 * dungeon's level gate, a closed instance, a raid without a raid group. One
 * event per line of the server's text; no transfer follows.
 */
export const areaTriggerMessageDataSchema = z.looseObject({ text: z.string() });

// -------------------------------------------------------------- instances

/**
 * `SMSG_RAID_INSTANCE_INFO`: the saved instances the raid frame lists, the
 * answer to raw `CMSG_REQUEST_RAID_INFO`. Per permanent bind: the map, its
 * `Difficulty` (0-3), the instance id, whether it is locked and extended, and
 * the seconds until it resets.
 */
export const raidInstanceInfoDataSchema = z.looseObject({
  locks: z.array(
    z.looseObject({
      map: z.number(),
      difficulty: z.number(),
      instanceId: z.number(),
      locked: z.boolean(),
      extended: z.boolean(),
      resetInSec: z.number(),
    }),
  ),
});
export type RaidInstanceInfoData = z.infer<typeof raidInstanceInfoDataSchema>;

/** `SMSG_INSTANCE_RESET` / `SMSG_UPDATE_LAST_INSTANCE`: one map, reset or held. */
export const instanceMapDataSchema = z.looseObject({ map: z.number() });
export type InstanceMapData = z.infer<typeof instanceMapDataSchema>;

/**
 * `SMSG_INSTANCE_RESET_FAILED`: the reset left `map` as it was; `reason` 0
 * players still inside, 1 a party member offline, 2 one zoning in.
 */
export const instanceResetFailedDataSchema = z.looseObject({ reason: z.number(), map: z.number() });
export type InstanceResetFailedData = z.infer<typeof instanceResetFailedDataSchema>;

/** `SMSG_UPDATE_INSTANCE_OWNERSHIP`: whether the character holds any saved instance, on every map arrival. */
export const updateInstanceOwnershipDataSchema = z.looseObject({ saved: z.boolean() });
export type UpdateInstanceOwnershipData = z.infer<typeof updateInstanceOwnershipDataSchema>;

/**
 * `SMSG_RAID_INSTANCE_MESSAGE`: a raid instance's welcome or reset warning.
 * `type` 1 hours left, 2 minutes left, 3 minutes left and leave, 4 welcome;
 * `locked`/`extended` on the welcome only.
 */
export const raidInstanceMessageDataSchema = z.looseObject({
  type: z.number(),
  map: z.number(),
  difficulty: z.number(),
  timeLeftSec: z.number(),
  locked: z.boolean().optional(),
  extended: z.boolean().optional(),
});
export type RaidInstanceMessageData = z.infer<typeof raidInstanceMessageDataSchema>;

/**
 * `MSG_SET_DUNGEON_DIFFICULTY` / `MSG_SET_RAID_DIFFICULTY` from the server:
 * the character's difficulty (dungeon 0 normal, 1 heroic; raid 0 10-player,
 * 1 25-player, 2 10-player heroic, 3 25-player heroic).
 */
export const setDifficultyDataSchema = z.looseObject({ difficulty: z.number(), inGroup: z.boolean() });
export type SetDifficultyData = z.infer<typeof setDifficultyDataSchema>;

// -------------------------------------------- world states, weather, time

/** `SMSG_INIT_WORLD_STATES`: the zone's world states (id → value) on entering it. */
export const initWorldStatesDataSchema = z.looseObject({
  map: z.number(),
  zone: z.number(),
  area: z.number(),
  states: z.array(z.looseObject({ id: z.number(), value: z.number() })),
});
export type InitWorldStatesData = z.infer<typeof initWorldStatesDataSchema>;

/** `SMSG_UPDATE_WORLD_STATE`: one world state changed. */
export const updateWorldStateDataSchema = z.looseObject({ id: z.number(), value: z.number() });
export type UpdateWorldStateData = z.infer<typeof updateWorldStateDataSchema>;

/** `SMSG_WEATHER`: the zone's `WeatherState` id, its intensity 0-1, and whether it changed abruptly. */
export const weatherDataSchema = z.looseObject({ weather: z.number(), intensity: z.number(), abrupt: z.boolean() });
export type WeatherData = z.infer<typeof weatherDataSchema>;

/**
 * `SMSG_LOGIN_SETTIMESPEED`: the server's local time at login, the wire's
 * packed `date` and its reading `time` ("YYYY-MM-DD HH:MM"), and the game
 * speed (game minutes per real second).
 */
export const loginSetTimeSpeedDataSchema = z.looseObject({ date: z.number(), time: z.string(), speed: z.number() });
export type LoginSetTimeSpeedData = z.infer<typeof loginSetTimeSpeedDataSchema>;

/** `SMSG_FORCE_*_SPEED_CHANGE` / `_RATE_CHANGE`: the speed the server set for the unit this client moves. */
export const forceSpeedChangeDataSchema = z.looseObject({ guid: guidSchema, speed: z.number() });
export type ForceSpeedChangeData = z.infer<typeof forceSpeedChangeDataSchema>;
export type AreaTriggerMessageData = z.infer<typeof areaTriggerMessageDataSchema>;

// ----------------------------------------------- quest / combat extension
//
// One schema per row of PROTOCOL.md's quest/combat whitelist, in the same
// order. All loose, all optional-where-the-module-says-conditional.

export const attackStartDataSchema = z.looseObject({
  attackerGuid: guidSchema,
  victimGuid: guidSchema,
});
export type AttackStartData = z.infer<typeof attackStartDataSchema>;

export const attackStopDataSchema = z.looseObject({
  attackerGuid: guidSchema,
  victimGuid: guidSchema,
  attackerDead: z.boolean(),
});
export type AttackStopData = z.infer<typeof attackStopDataSchema>;

/** One melee swing, either direction. Per-school sub-damages are pre-summed. */
export const attackerStateUpdateDataSchema = z.looseObject({
  attackerGuid: guidSchema,
  victimGuid: guidSchema,
  hitInfo: z.number(),
  damage: z.number(),
  overkill: z.number(),
  absorb: z.number(),
  resist: z.number(),
  blocked: z.number(),
  victimState: z.number(),
  miss: z.boolean(),
  crit: z.boolean(),
});
export type AttackerStateUpdateData = z.infer<typeof attackerStateUpdateDataSchema>;

/** The item a cast was used from, and whether another spell set it off; each absent when it is not so. */
const castOriginFields = {
  castItemGuid: guidSchema.optional(),
  triggered: z.boolean().optional(),
};

export const spellStartDataSchema = z.looseObject({
  casterGuid: guidSchema,
  spellId: z.number(),
  castTimeMs: z.number(),
  targetGuid: guidSchema.optional(),
  ...castOriginFields,
});
export type SpellStartData = z.infer<typeof spellStartDataSchema>;

export const spellGoDataSchema = z.looseObject({
  casterGuid: guidSchema,
  spellId: z.number(),
  hitGuids: z.array(guidSchema),
  misses: z.array(z.looseObject({ guid: guidSchema, reason: z.number() })),
  /**
   * A Death Knight's rune list, on a player's cast that spent or activated
   * runes: the ready-rune bit masks before and after the cast (bit n is rune
   * n, 0-1 blood, 2-3 unholy, 4-5 frost by slot), and each rune spent with
   * how much of its cooldown had passed, 0-255 of the whole. Absent otherwise.
   */
  runesBefore: z.number().optional(),
  runesAfter: z.number().optional(),
  runesSpent: z.array(z.looseObject({ index: z.number(), passed: z.number() })).optional(),
  ...castOriginFields,
});
export type SpellGoData = z.infer<typeof spellGoDataSchema>;

/**
 * `result` is a SpellCastResult code; `reason` is its name (`spellCastResultName`), undefined for an unknown code.
 * The rest is what the refusal names, on the codes that name something: the
 * reagent missing, the spell focus wanted (a SpellFocusObject.dbc id), the
 * tool items, the tool categories (TotemCategory.dbc ids).
 */
export const castFailedDataSchema = z
  .looseObject({
    spellId: z.number(),
    result: z.number(),
    missingItem: z.number().optional(),
    spellFocus: z.number().optional(),
    toolItems: z.array(z.number()).optional(),
    toolCategories: z.array(z.number()).optional(),
  })
  .transform(withCastReason);
export type CastFailedData = z.infer<typeof castFailedDataSchema>;

export const spellFailureDataSchema = z
  .looseObject({
    casterGuid: guidSchema,
    spellId: z.number(),
    result: z.number(),
  })
  .transform(withCastReason);
export type SpellFailureData = z.infer<typeof spellFailureDataSchema>;

/** `SMSG_SPELL_DELAYED`: a cast in range pushed back by `delayMs` (damage taken while casting). */
export const spellDelayedDataSchema = z.looseObject({
  casterGuid: guidSchema,
  delayMs: z.number(),
});
export type SpellDelayedData = z.infer<typeof spellDelayedDataSchema>;

export const periodicAuraLogDataSchema = z.looseObject({
  targetGuid: guidSchema,
  casterGuid: guidSchema,
  spellId: z.number(),
  auraType: z.number(),
  amount: z.number(),
});
export type PeriodicAuraLogData = z.infer<typeof periodicAuraLogDataSchema>;

/**
 * One direct spell hit, the combat-log line a client prints for it. The core
 * sends it to every client in range, so it names fights around us as well as
 * our own. `schoolMask` is the `SpellSchoolMask` bit set (1 physical, 2 holy,
 * 4 fire, 8 nature, 16 frost, 32 shadow, 64 arcane); `crit` is the
 * `SPELL_HIT_TYPE_CRIT` bit of the raw `hitInfo`. `rank`/`name` are the
 * client's Spell.dbc reading of `spellId`, absent when the core has none.
 */
export const spellNonMeleeDamageLogDataSchema = z.looseObject({
  targetGuid: guidSchema,
  casterGuid: guidSchema,
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
  damage: z.number(),
  overkill: z.number(),
  schoolMask: z.number(),
  absorb: z.number(),
  resist: z.number(),
  blocked: z.number(),
  hitInfo: z.number(),
  crit: z.boolean(),
});
export type SpellNonMeleeDamageLogData = z.infer<typeof spellNonMeleeDamageLogDataSchema>;

/** One direct heal: `amount` is the whole heal, `overheal` the part past full health. */
export const spellHealLogDataSchema = z.looseObject({
  targetGuid: guidSchema,
  casterGuid: guidSchema,
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
  amount: z.number(),
  overheal: z.number(),
  absorb: z.number(),
  crit: z.boolean(),
});
export type SpellHealLogData = z.infer<typeof spellHealLogDataSchema>;

/** One power gain from a spell; `powerType` 0 mana, 1 rage, 2 focus, 3 energy, 4 happiness, 5 runes, 6 runic power. */
export const spellEnergizeLogDataSchema = z.looseObject({
  targetGuid: guidSchema,
  casterGuid: guidSchema,
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
  powerType: z.number(),
  amount: z.number(),
});
export type SpellEnergizeLogData = z.infer<typeof spellEnergizeLogDataSchema>;

/** `SMSG_SPELLORDAMAGE_IMMUNE`: "Immune" in the combat log — `targetGuid` was immune to `casterGuid`'s spell. */
export const spellOrDamageImmuneDataSchema = z.looseObject({
  casterGuid: guidSchema,
  targetGuid: guidSchema,
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
});
export type SpellOrDamageImmuneData = z.infer<typeof spellOrDamageImmuneDataSchema>;

/**
 * `SMSG_ENVIRONMENTAL_DAMAGE_LOG`: damage from the world, not a unit. `type` 0
 * fatigue, 1 drowning, 2 falling, 3 lava, 4 slime, 5 fire.
 */
export const environmentalDamageLogDataSchema = z.looseObject({
  victimGuid: guidSchema,
  type: z.number(),
  amount: z.number(),
  resist: z.number(),
  absorb: z.number(),
});
export type EnvironmentalDamageLogData = z.infer<typeof environmentalDamageLogDataSchema>;

/** One aura a dispel took or failed to take, with the client's Spell.dbc reading of it. */
const dispelledAuraSchema = z.looseObject({
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
});

/**
 * `SMSG_SPELLDISPELLOG` / `SMSG_SPELLSTEALLOG`: `casterGuid`'s `spellId`
 * dispelled (or stole) `auras` from `targetGuid`. Sent to every client in range.
 */
export const spellDispelLogDataSchema = z.looseObject({
  targetGuid: guidSchema,
  casterGuid: guidSchema,
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
  auras: z.array(dispelledAuraSchema),
});
export type SpellDispelLogData = z.infer<typeof spellDispelLogDataSchema>;

/** `SMSG_DISPEL_FAILED`: the `auras` on `targetGuid` that resisted `casterGuid`'s dispel or Spellsteal. */
export const dispelFailedDataSchema = z.looseObject({
  casterGuid: guidSchema,
  targetGuid: guidSchema,
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
  auras: z.array(dispelledAuraSchema),
});
export type DispelFailedData = z.infer<typeof dispelFailedDataSchema>;

/**
 * `SMSG_THREAT_UPDATE` / `SMSG_HIGHEST_THREAT_UPDATE`: a creature's threat
 * list, sent at most once a second per creature in combat in range. `threat`
 * is the core's threat × 100; `topGuid` (the highest-threat update only) is
 * the creature's new victim.
 */
export const threatUpdateDataSchema = z.looseObject({
  unitGuid: guidSchema,
  topGuid: guidSchema.optional(),
  entries: z.array(z.looseObject({ guid: guidSchema, threat: z.number() })),
});
export type ThreatUpdateData = z.infer<typeof threatUpdateDataSchema>;

/** `SMSG_THREAT_REMOVE`: `guid` left `unitGuid`'s threat list. */
export const threatRemoveDataSchema = z.looseObject({ unitGuid: guidSchema, guid: guidSchema });
export type ThreatRemoveData = z.infer<typeof threatRemoveDataSchema>;

/** `SMSG_THREAT_CLEAR`: `unitGuid`'s threat list emptied. */
export const threatClearDataSchema = z.looseObject({ unitGuid: guidSchema });
export type ThreatClearData = z.infer<typeof threatClearDataSchema>;

/**
 * One visible aura slot. `spellId: 0` means the slot was cleared, and then the
 * module sends `removed: true` instead of the optional fields — which is why
 * every field but `slot`/`spellId` is optional here.
 */
export const auraSchema = z.looseObject({
  slot: z.number(),
  spellId: z.number(),
  removed: z.boolean().optional(),
  flags: z.number().optional(),
  level: z.number().optional(),
  stacks: z.number().optional(),
  casterGuid: guidSchema.optional(),
  maxDuration: z.number().optional(),
  duration: z.number().optional(),
  /** The client's Spell.dbc name for the id, as its buff frame shows it; absent when the module has none. */
  name: z.string().optional(),
});
export type AuraData = z.infer<typeof auraSchema>;

/** `SMSG_AURA_UPDATE` (changed slots) and `SMSG_AURA_UPDATE_ALL` (full list). */
export const auraUpdateDataSchema = z.looseObject({
  targetGuid: guidSchema,
  auras: z.array(auraSchema),
});
export type AuraUpdateData = z.infer<typeof auraUpdateDataSchema>;

/** `SMSG_UPDATE_COMBO_POINTS`: the combo points held and on whom (`"0"` when on no one), sent on every change. */
export const updateComboPointsDataSchema = z.looseObject({
  targetGuid: guidSchema,
  points: z.number(),
});
export type UpdateComboPointsData = z.infer<typeof updateComboPointsDataSchema>;

/** `SMSG_CONVERT_RUNE`: Death Knight rune `index` (0-5) became `runeType` (0 blood, 1 unholy, 2 frost, 3 death). */
export const convertRuneDataSchema = z.looseObject({
  index: z.number(),
  runeType: z.number(),
});
export type ConvertRuneData = z.infer<typeof convertRuneDataSchema>;

/** `MSG_CHANNEL_START`: a unit in range began channelling `spellId` for `durationMs`. */
export const channelStartDataSchema = z.looseObject({
  casterGuid: guidSchema,
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
  durationMs: z.number(),
});
export type ChannelStartData = z.infer<typeof channelStartDataSchema>;

/** `MSG_CHANNEL_UPDATE`: the channel's time left after a pushback; 0 is its end. */
export const channelUpdateDataSchema = z.looseObject({
  casterGuid: guidSchema,
  timeMs: z.number(),
});
export type ChannelUpdateData = z.infer<typeof channelUpdateDataSchema>;

/**
 * `SMSG_TOTEM_CREATED`: one of our totems in `slot` (0 fire, 1 earth, 2 water,
 * 3 air — the slot `CMSG_TOTEM_DESTROYED` takes), its guid, how long it lasts
 * and the spell that summoned it.
 */
export const totemCreatedDataSchema = z.looseObject({
  slot: z.number(),
  guid: guidSchema,
  durationMs: z.number(),
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
});
export type TotemCreatedData = z.infer<typeof totemCreatedDataSchema>;

/**
 * `SMSG_START_MIRROR_TIMER`: a breath, fatigue or fire bar (`type` 1, 0, 2)
 * at `value` of `max` ms, moving by `scale` ms per ms (-1 draining, 10
 * refilling). Sent only on a change, never per tick.
 */
export const startMirrorTimerDataSchema = z.looseObject({
  type: z.number(),
  value: z.number(),
  max: z.number(),
  scale: z.number(),
  paused: z.boolean(),
  spellId: z.number(),
});
export type StartMirrorTimerData = z.infer<typeof startMirrorTimerDataSchema>;

/** `SMSG_STOP_MIRROR_TIMER`: the bar of this `type` is gone (refilled, or the character died). */
export const stopMirrorTimerDataSchema = z.looseObject({ type: z.number() });
export type StopMirrorTimerData = z.infer<typeof stopMirrorTimerDataSchema>;

export const logXpGainDataSchema = z.looseObject({
  victimGuid: guidSchema,
  amount: z.number(),
  fromKill: z.boolean(),
});
export type LogXpGainData = z.infer<typeof logXpGainDataSchema>;

/**
 * `Unit::Kill`'s kill record: who landed the killing blow and on what, sent
 * to the killer's party (or the killer alone) for a kill that rewards a
 * player. `killerGuid` may be another member's.
 */
export const partyKillLogDataSchema = z.looseObject({
  killerGuid: guidSchema,
  victimGuid: guidSchema,
});
export type PartyKillLogData = z.infer<typeof partyKillLogDataSchema>;

export const levelUpInfoDataSchema = z.looseObject({
  level: z.number(),
  healthGained: z.number(),
});
export type LevelUpInfoData = z.infer<typeof levelUpInfoDataSchema>;

export const itemPushResultDataSchema = z.looseObject({
  playerGuid: guidSchema,
  itemId: z.number(),
  count: z.number(),
  totalCount: z.number(),
  bagSlot: z.number(),
  itemSlot: z.number(),
  looted: z.boolean(),
  created: z.boolean(),
});
export type ItemPushResultData = z.infer<typeof itemPushResultDataSchema>;

export const questGiverStatusDataSchema = z.looseObject({
  guid: guidSchema,
  status: z.number(),
});
export type QuestGiverStatusData = z.infer<typeof questGiverStatusDataSchema>;

/**
 * `SMSG_QUESTGIVER_STATUS_MULTIPLE`: the marker for every questgiver in view,
 * sent on login/level-up/quest reward and in answer to
 * `questgiver_status_multiple_query`. Same `status` domain as the single form.
 */
export const questGiverStatusMultipleDataSchema = z.looseObject({
  statuses: z.array(questGiverStatusDataSchema),
});
export type QuestGiverStatusMultipleData = z.infer<typeof questGiverStatusMultipleDataSchema>;

/**
 * `SMSG_QUEST_QUERY_RESPONSE`: the quest template the client's log renders
 * from. `requiredNpcOrGo[i].entry` is a creature entry, or a gameobject entry
 * with bit 31 set (the client's own convention); a zero entry with a non-empty
 * `text` is a scripted event objective. An exploration objective has no slot:
 * it is `flags & 0x4` (`QUEST_FLAGS_EXPLORATION`), with `areaDescription` as
 * its line of text.
 */
export const questQueryResponseDataSchema = z.looseObject({
  questId: z.number(),
  method: z.number().optional(),
  level: z.number().optional(),
  minLevel: z.number().optional(),
  type: z.number().optional(),
  suggestedPlayers: z.number().optional(),
  /** The template's `QUEST_FLAGS_*` word, raw (`Flags & 0xFFFF`); absent from a module older than the field. */
  flags: z.number().optional(),
  title: z.string(),
  objectives: z.string().optional(),
  details: z.string().optional(),
  areaDescription: z.string().optional(),
  completedText: z.string().optional(),
  requiredNpcOrGo: z.array(z.looseObject({ entry: z.number(), count: z.number(), text: z.string().optional() })),
  requiredItems: z.array(z.looseObject({ itemId: z.number(), count: z.number() })),
});
export type QuestQueryResponseData = z.infer<typeof questQueryResponseDataSchema>;

/**
 * One objective area of a quest, as `SMSG_QUEST_POI_QUERY_RESPONSE` carries it:
 * the shape a client shades on its world map. `objectiveIndex` -1 marks
 * where the quest is turned in; any other value is the objective the area is
 * for, served raw. `points` are the polygon's corners in world x/y,
 * the frame `moveTo` takes, with no z. `worldMapAreaId` and `floor` name the
 * client's map page (`WorldMapArea.dbc`), not a zone id; `priority` and
 * `flags` are served raw.
 */
export const questPoiSchema = z.looseObject({
  poiId: z.number(),
  objectiveIndex: z.number(),
  map: z.number(),
  worldMapAreaId: z.number(),
  floor: z.number(),
  priority: z.number(),
  flags: z.number(),
  points: z.array(z.looseObject({ x: z.number(), y: z.number() })),
});
export type QuestPoi = z.infer<typeof questPoiSchema>;

/**
 * `SMSG_QUEST_POI_QUERY_RESPONSE`: the answer to `CMSG_QUEST_POI_QUERY`, one
 * row per distinct quest id asked, in no particular order. `pois` is empty
 * both for a quest not in the log and for one the server has no areas for.
 */
export const questPoiQueryResponseDataSchema = z.looseObject({
  quests: z.array(z.looseObject({ questId: z.number(), pois: z.array(questPoiSchema) })),
});
export type QuestPoiQueryResponseData = z.infer<typeof questPoiQueryResponseDataSchema>;

/** One row of a questgiver's list, in either of the two shapes that carry it. */
export const offeredQuestSchema = z.looseObject({
  questId: z.number(),
  icon: z.number(),
  level: z.number(),
  title: z.string(),
  repeatable: z.boolean().optional(),
});
export type OfferedQuest = z.infer<typeof offeredQuestSchema>;

export const questGiverQuestListDataSchema = z.looseObject({
  guid: guidSchema,
  greeting: z.string(),
  quests: z.array(offeredQuestSchema),
});
export type QuestGiverQuestListData = z.infer<typeof questGiverQuestListDataSchema>;

/** An item reward: fixed (`rewards`) or one of a choice (`choiceRewards`). */
export const questRewardItemSchema = z.looseObject({
  itemId: z.number(),
  count: z.number(),
});
export type QuestRewardItem = z.infer<typeof questRewardItemSchema>;

export const questGiverQuestDetailsDataSchema = z.looseObject({
  guid: guidSchema,
  questId: z.number(),
  title: z.string(),
  details: z.string(),
  objectives: z.string(),
  choiceRewards: z.array(questRewardItemSchema),
  rewards: z.array(questRewardItemSchema),
  money: z.number(),
  xp: z.number(),
});
export type QuestGiverQuestDetailsData = z.infer<typeof questGiverQuestDetailsDataSchema>;

export const questGiverRequestItemsDataSchema = z.looseObject({
  guid: guidSchema,
  questId: z.number(),
  title: z.string(),
  text: z.string(),
  requiredMoney: z.number(),
  requiredItems: z.array(questRewardItemSchema),
  completable: z.boolean(),
});
export type QuestGiverRequestItemsData = z.infer<typeof questGiverRequestItemsDataSchema>;

export const questGiverOfferRewardDataSchema = z.looseObject({
  guid: guidSchema,
  questId: z.number(),
  title: z.string(),
  text: z.string(),
  choiceRewards: z.array(questRewardItemSchema),
  rewards: z.array(questRewardItemSchema),
  money: z.number(),
  xp: z.number(),
});
export type QuestGiverOfferRewardData = z.infer<typeof questGiverOfferRewardDataSchema>;

export const questGiverQuestCompleteDataSchema = z.looseObject({
  questId: z.number(),
  xp: z.number(),
  money: z.number(),
});
export type QuestGiverQuestCompleteData = z.infer<typeof questGiverQuestCompleteDataSchema>;

export const questGiverQuestFailedDataSchema = z.looseObject({
  questId: z.number(),
  reason: z.number(),
});
export type QuestGiverQuestFailedData = z.infer<typeof questGiverQuestFailedDataSchema>;

/**
 * Why a quest cannot be taken (`Player::SendCanTakeQuestResponse`): the raw
 * `QuestFailedReason`. The quest is not named on the wire.
 */
export const questGiverQuestInvalidDataSchema = z.looseObject({ reason: z.number() });
export type QuestGiverQuestInvalidData = z.infer<typeof questGiverQuestInvalidDataSchema>;

/** Kill (or gameobject, `entry | 0x80000000`) credit toward one objective. */
export const questUpdateAddKillDataSchema = z.looseObject({
  questId: z.number(),
  entry: z.number(),
  current: z.number(),
  required: z.number(),
  guid: guidSchema,
});
export type QuestUpdateAddKillData = z.infer<typeof questUpdateAddKillDataSchema>;

/** The core sends this one empty; item progress lives in the quest-log fields. */
export const questUpdateAddItemDataSchema = z.looseObject({});
export type QuestUpdateAddItemData = z.infer<typeof questUpdateAddItemDataSchema>;

export const questUpdateQuestIdDataSchema = z.looseObject({ questId: z.number() });
export type QuestUpdateQuestIdData = z.infer<typeof questUpdateQuestIdDataSchema>;

export const gossipOptionSchema = z.looseObject({
  optionId: z.number(),
  icon: z.number(),
  text: z.string(),
  /** Choosing this option takes a typed code (`gossipSelect`'s `code`). */
  coded: z.boolean().optional(),
  /** Copper the option costs, which a client confirms first. Absent when 0. */
  boxMoney: z.number().optional(),
  /** The confirm text a client shows before the option is taken. Absent when empty. */
  boxText: z.string().optional(),
});
export type GossipOption = z.infer<typeof gossipOptionSchema>;

/**
 * A gossip menu — which, on a gossip-flagged questgiver, is *also* how the
 * quest list arrives (`quests[]`), instead of `SMSG_QUESTGIVER_QUEST_LIST`.
 * Callers that want offered quests must accept either opcode.
 */
export const gossipMessageDataSchema = z.looseObject({
  guid: guidSchema,
  menuId: z.number(),
  textId: z.number(),
  options: z.array(gossipOptionSchema),
  quests: z.array(offeredQuestSchema),
});
export type GossipMessageData = z.infer<typeof gossipMessageDataSchema>;

/**
 * `SMSG_NPC_TEXT_UPDATE`: the body text of a gossip window, the answer to a raw
 * `CMSG_NPC_TEXT_QUERY` on the `textId` `SMSG_GOSSIP_MESSAGE` carries. A
 * client shows one of `texts`, picked by `probability`; `text` is the male
 * form and `textFemale` the female, and `$N` in either is the reader's name.
 */
export const npcTextUpdateDataSchema = z.looseObject({
  textId: z.number(),
  texts: z.array(z.looseObject({ probability: z.number(), text: z.string(), textFemale: z.string(), language: z.number() })),
});
export type NpcTextUpdateData = z.infer<typeof npcTextUpdateDataSchema>;

/** `SMSG_PLAYED_TIME`: the answer to `CMSG_PLAYED_TIME` — time played in total and at this level, in seconds. */
export const playedTimeDataSchema = z.looseObject({
  totalSec: z.number(),
  levelSec: z.number(),
  show: z.boolean(),
});
export type PlayedTimeData = z.infer<typeof playedTimeDataSchema>;

/** `SMSG_QUERY_TIME_RESPONSE`: the answer to `CMSG_QUERY_TIME` — the server's clock (unix seconds) and the seconds until daily quests reset. */
export const queryTimeResponseDataSchema = z.looseObject({
  serverTime: z.number(),
  dailyResetInSec: z.number(),
});
export type QueryTimeResponseData = z.infer<typeof queryTimeResponseDataSchema>;

/**
 * `SMSG_SET_PROFICIENCY`: the item subclasses this character can use for one
 * item class (2 weapon, 4 armour), as a bit mask over the subclass ids; the
 * whole mask each time.
 */
export const setProficiencyDataSchema = z.looseObject({
  itemClass: z.number(),
  subclassMask: z.number(),
});
export type SetProficiencyData = z.infer<typeof setProficiencyDataSchema>;

export const emptyDataSchema = z.looseObject({});
export type EmptyData = z.infer<typeof emptyDataSchema>;

/** One row of an open loot window. `slotType` 0 is free to loot. */
export const lootItemSchema = z.looseObject({
  slot: z.number(),
  itemId: z.number(),
  count: z.number(),
  slotType: z.number(),
});
export type LootItemData = z.infer<typeof lootItemSchema>;

export const lootWindowDataSchema = z.looseObject({
  guid: guidSchema,
  lootType: z.number(),
  gold: z.number(),
  items: z.array(lootItemSchema),
});
export type LootWindowData = z.infer<typeof lootWindowDataSchema>;

/**
 * The refusal form of `SMSG_LOOT_RESPONSE` (`Player::SendLootError`): the
 * same opcode with `lootType` 0 and a `LootError` code in place of gold and
 * items. No window opens and no release follows (module/PROTOCOL.md).
 */
export const lootErrorDataSchema = z.looseObject({
  guid: guidSchema,
  lootType: z.number(),
  error: z.number(),
});
export type LootErrorData = z.infer<typeof lootErrorDataSchema>;

export const lootResponseDataSchema = z.union([lootWindowDataSchema, lootErrorDataSchema]);
export type LootResponseData = z.infer<typeof lootResponseDataSchema>;

/** True for the refusal form of `SMSG_LOOT_RESPONSE`. */
export function isLootError(data: LootResponseData): data is LootErrorData {
  return typeof (data as { error?: unknown }).error === "number";
}

/** `LootError` (LootMgr.h) by code; what a client's error line would say. */
export const LOOT_ERROR_NAMES = {
  0: "didnt_kill",
  4: "too_far",
  5: "bad_facing",
  6: "locked",
  8: "not_standing",
  9: "stunned",
  10: "player_not_found",
  11: "play_time_exceeded",
  12: "master_inv_full",
  13: "master_unique_item",
  14: "master_other",
  15: "already_pickpocketed",
  16: "not_while_shapeshifted",
} as const satisfies Record<number, string>;
export type LootErrorName = (typeof LOOT_ERROR_NAMES)[keyof typeof LOOT_ERROR_NAMES] | "unknown";

export function lootErrorName(code: number): LootErrorName {
  return (LOOT_ERROR_NAMES as Record<number, LootErrorName | undefined>)[code] ?? "unknown";
}

export const lootRemovedDataSchema = z.looseObject({ slot: z.number() });
export type LootRemovedData = z.infer<typeof lootRemovedDataSchema>;

export const lootMoneyNotifyDataSchema = z.looseObject({ money: z.number() });
export type LootMoneyNotifyData = z.infer<typeof lootMoneyNotifyDataSchema>;

export const lootReleaseResponseDataSchema = z.looseObject({ guid: guidSchema });
export type LootReleaseResponseData = z.infer<typeof lootReleaseResponseDataSchema>;

/** `slot` is 1-based; `leftInStock` -1 means unlimited. */
export const vendorItemSchema = z.looseObject({
  slot: z.number(),
  itemId: z.number(),
  price: z.number(),
  buyCount: z.number(),
  leftInStock: z.number(),
  extendedCost: z.number(),
});
export type VendorItem = z.infer<typeof vendorItemSchema>;

export const listInventoryDataSchema = z.looseObject({
  vendorGuid: guidSchema,
  items: z.array(vendorItemSchema),
  emptyReason: z.number().optional(),
});
export type ListInventoryData = z.infer<typeof listInventoryDataSchema>;

export const buyItemDataSchema = z.looseObject({
  vendorGuid: guidSchema,
  slot: z.number(),
  count: z.number(),
});
export type BuyItemData = z.infer<typeof buyItemDataSchema>;

export const buyFailedDataSchema = z.looseObject({
  vendorGuid: guidSchema,
  itemId: z.number(),
  result: z.number(),
});
export type BuyFailedData = z.infer<typeof buyFailedDataSchema>;

export const sellItemDataSchema = z.looseObject({
  vendorGuid: guidSchema,
  itemGuid: guidSchema,
  result: z.number(),
});
export type SellItemData = z.infer<typeof sellItemDataSchema>;

/**
 * `SMSG_SOCKET_GEMS_RESULT`: the answer to a raw `CMSG_SOCKET_GEMS` that went
 * through (a refusal is mostly silence): the item and the enchantment id now
 * in each of its three sockets and in its socket bonus, 0 for none.
 */
export const socketGemsResultDataSchema = z.looseObject({
  itemGuid: guidSchema,
  socket0: z.number(),
  socket1: z.number(),
  socket2: z.number(),
  bonus: z.number(),
});
export type SocketGemsResultData = z.infer<typeof socketGemsResultDataSchema>;

/** One item of a refund's cost; rows with no item are not served. */
export const refundCostItemSchema = z.looseObject({ itemId: z.number(), count: z.number() });

/**
 * `SMSG_ITEM_REFUND_INFO_RESPONSE`: the answer to a raw `CMSG_ITEM_REFUND_INFO`
 * for an item bought with an extended cost and still refundable. `money` is
 * copper; `items` is what the refund would hand back; `elapsedSeconds` is the
 * played time since the purchase.
 */
export const itemRefundInfoResponseDataSchema = z.looseObject({
  itemGuid: guidSchema,
  money: z.number(),
  honorPoints: z.number(),
  arenaPoints: z.number(),
  items: z.array(refundCostItemSchema),
  elapsedSeconds: z.number(),
});
export type ItemRefundInfoResponseData = z.infer<typeof itemRefundInfoResponseDataSchema>;

/**
 * `SMSG_ITEM_REFUND_RESULT`: the verdict on a raw `CMSG_ITEM_REFUND`. `result`
 * 0 is a refund done, with what came back (`money` in copper, `honorPoints`,
 * `arenaPoints`, `items`); 10 is a refusal (the refund window has run out, or
 * the returned items would not fit in the bags) and carries nothing more.
 * Other refusals send no packet.
 */
export const itemRefundResultDataSchema = z.looseObject({
  itemGuid: guidSchema,
  result: z.number(),
  money: z.number().optional(),
  honorPoints: z.number().optional(),
  arenaPoints: z.number().optional(),
  items: z.array(refundCostItemSchema).optional(),
});
export type ItemRefundResultData = z.infer<typeof itemRefundResultDataSchema>;

/**
 * One row of a trainer's spell list. `cost` is copper, already discounted by
 * the server for reputation; `reqSkill` is a skill-line id (0 = none).
 * `state` is the availability the server computed — see
 * `TRAINER_SPELL_STATE` in client.ts for the mapping, and note that it says
 * nothing about affordability.
 */
export const trainerSpellSchema = z.looseObject({
  spellId: z.number(),
  /** The row's label, as the trainer window shows it (Spell.dbc). */
  name: z.string().optional(),
  state: z.number(),
  cost: z.number(),
  reqLevel: z.number(),
  reqSkill: z.number(),
  reqSkillValue: z.number(),
});
export type TrainerSpellData = z.infer<typeof trainerSpellSchema>;

/** `trainerType` 0 class, 1 mount, 2 tradeskill, 3 pet. */
export const trainerListDataSchema = z.looseObject({
  guid: guidSchema,
  trainerType: z.number(),
  spells: z.array(trainerSpellSchema),
  greeting: z.string().optional(),
});
export type TrainerListData = z.infer<typeof trainerListDataSchema>;

export const trainerBuySucceededDataSchema = z.looseObject({
  guid: guidSchema,
  spellId: z.number(),
});
export type TrainerBuySucceededData = z.infer<typeof trainerBuySucceededDataSchema>;

/** `reason` is a `Trainer::FailReason`; `TRAINER_BUY_FAIL_HINTS` renders it. */
export const trainerBuyFailedDataSchema = z.looseObject({
  guid: guidSchema,
  spellId: z.number(),
  reason: z.number(),
});
export type TrainerBuyFailedData = z.infer<typeof trainerBuyFailedDataSchema>;

/**
 * The stance facts of a spellbook row's Spell.dbc entry, each absent when the
 * row has none (module/PROTOCOL.md, "Spellbook, cooldowns, talents"): the
 * shapeshift form ids the spell may be cast in and may not, and the form a
 * form-changing spell puts the caster in.
 */
const spellStanceFields = {
  stances: z.array(z.number()).optional(),
  stancesNot: z.array(z.number()).optional(),
  form: z.number().optional(),
};

/**
 * What a spellbook row's recipe takes and makes, each absent when the row has
 * none (module/PROTOCOL.md, "Spellbook, cooldowns, talents").
 */
const spellRecipeFields = {
  reagents: z.array(z.looseObject({ itemId: z.number(), count: z.number() })).optional(),
  toolItems: z.array(z.number()).optional(),
  toolCategories: z.array(z.number()).optional(),
  spellFocus: z.number().optional(),
  creates: z.looseObject({ itemId: z.number(), count: z.number(), maxCount: z.number().optional() }).optional(),
  skillId: z.number().optional(),
  yellowAt: z.number().optional(),
  grayAt: z.number().optional(),
};

/** The names of those fields, for a reader of a book event that leaves them to `state.spell()`. */
export const SPELL_RECIPE_FIELDS: ReadonlySet<string> = new Set(Object.keys(spellRecipeFields));

/**
 * One spellbook row. `rank` and `name` are what a client reads from its own
 * Spell.dbc for the id (1 / absent for an unranked or unknown spell); the
 * module serves them the way it serves item-template fields, and the stance
 * facts beside them.
 */
export const knownSpellSchema = z.looseObject({
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
  ...spellStanceFields,
  ...spellRecipeFields,
  clientCooldown: clientCooldownSchema.optional(),
});
export type KnownSpellData = z.infer<typeof knownSpellSchema>;

/**
 * One login-time cooldown row from `SMSG_INITIAL_SPELLS`. A spell with a
 * category cooldown carries it in `categoryCooldownMs` and 0 in `cooldownMs`.
 */
export const initialCooldownSchema = z.looseObject({
  spellId: z.number(),
  itemId: z.number(),
  category: z.number(),
  cooldownMs: z.number(),
  categoryCooldownMs: z.number(),
});

/** `SMSG_INITIAL_SPELLS`: the whole spellbook (active spec) plus running cooldowns, at login. */
export const initialSpellsDataSchema = z.looseObject({
  spells: z.array(knownSpellSchema),
  cooldowns: z.array(initialCooldownSchema),
});
export type InitialSpellsData = z.infer<typeof initialSpellsDataSchema>;

export const learnedSpellDataSchema = knownSpellSchema;
export type LearnedSpellData = z.infer<typeof learnedSpellDataSchema>;

export const removedSpellDataSchema = z.looseObject({ spellId: z.number() });
export type RemovedSpellData = z.infer<typeof removedSpellDataSchema>;

/** `SMSG_SUPERCEDED_SPELL`: `supersededSpellId` leaves the book, `spellId` replaces it. */
export const supersededSpellDataSchema = z.looseObject({
  supersededSpellId: z.number(),
  spellId: z.number(),
  rank: z.number().optional(),
  name: z.string().optional(),
  ...spellStanceFields,
  ...spellRecipeFields,
  clientCooldown: clientCooldownSchema.optional(),
});
export type SupersededSpellData = z.infer<typeof supersededSpellDataSchema>;

/** `SMSG_SPELL_COOLDOWN`: cooldowns that just started; `flags & 1` means the GCD was included, and a 0 ms row is the GCD alone. */
export const spellCooldownDataSchema = z.looseObject({
  guid: guidSchema,
  flags: z.number(),
  cooldowns: z.array(z.looseObject({ spellId: z.number(), cooldownMs: z.number(), clientCooldown: clientCooldownSchema.optional() })),
});
export type SpellCooldownData = z.infer<typeof spellCooldownDataSchema>;

/** `SMSG_COOLDOWN_EVENT` / `SMSG_CLEAR_COOLDOWN`: one spell's cooldown started or was cleared. */
export const cooldownEventDataSchema = z.looseObject({
  spellId: z.number(),
  guid: guidSchema,
});
export type CooldownEventData = z.infer<typeof cooldownEventDataSchema>;

/** `SMSG_MODIFY_COOLDOWN`: a running cooldown's end moves by `deltaMs`. */
export const modifyCooldownDataSchema = z.looseObject({ spellId: z.number(), guid: guidSchema, deltaMs: z.number() });
export type ModifyCooldownData = z.infer<typeof modifyCooldownDataSchema>;

/** `SMSG_ITEM_COOLDOWN`: an item with a use effect was just put on; its use waits 30 s. */
export const itemCooldownDataSchema = z.looseObject({ itemGuid: guidSchema, spellId: z.number() });
export type ItemCooldownData = z.infer<typeof itemCooldownDataSchema>;

/**
 * `SMSG_SET_FLAT_SPELL_MODIFIER` / `SMSG_SET_PCT_SPELL_MODIFIER`: the total the
 * character's talents, glyphs and auras add to one property (`op`: 11 the
 * cooldown, 21 the global cooldown) of its spells with family bit `bit`.
 */
export const spellModifierDataSchema = z.looseObject({ bit: z.number(), op: z.number(), total: z.number() });
export type SpellModifierData = z.infer<typeof spellModifierDataSchema>;

export const talentRowSchema = z.looseObject({
  talentId: z.number(),
  /** 0-based: rank 0 is the first point. */
  rank: z.number(),
});

/**
 * `SMSG_TALENTS_INFO` for the player. The pet form arrives as `{ pet: true }`
 * with nothing else (the pet bar itself is `SMSG_PET_SPELLS`).
 */
export const talentsInfoDataSchema = z.looseObject({
  pet: z.boolean(),
  unspentPoints: z.number().optional(),
  specCount: z.number().optional(),
  activeSpec: z.number().optional(),
  specs: z
    .array(
      z.looseObject({
        talents: z.array(talentRowSchema),
        /**
         * The spec's glyph slots, slot = index: a `GlyphProperties.dbc` id (0
         * for an empty slot) with the glyph's spell and name from the
         * client's own data; absent from a module older than the field.
         */
        glyphs: z
          .array(z.looseObject({ slot: z.number(), glyphId: z.number(), spellId: z.number().optional(), name: z.string().optional() }))
          .optional(),
      }),
    )
    .optional(),
});
export type TalentsInfoData = z.infer<typeof talentsInfoDataSchema>;

/**
 * One achievement as the module serves it (issue #8): the id and the
 * wire's packed time, plus `name`/`points`/`categoryId` when the module could
 * read `Achievement.dbc` — client-cache knowledge, the same class as item and
 * spell names. Absent DBC means ids only, never a guessed name.
 */
export const achievementSchema = z.looseObject({
  achievementId: z.number(),
  /** The wire's packed bitfield (`AppendPackedTime`). */
  date: z.number(),
  /** The module's reading of `date`, `YYYY-MM-DD HH:MM`. */
  time: z.string().optional(),
  name: z.string().optional(),
  points: z.number().optional(),
  categoryId: z.number().optional(),
});
export type Achievement = z.infer<typeof achievementSchema>;

/**
 * `SMSG_ACHIEVEMENT_EARNED`. The core broadcasts this in **say range**, so the
 * event routinely describes another player: `self` is the equality with our own
 * guid and is the only thing that makes it ours. Never key on the opcode alone.
 */
export const achievementEarnedDataSchema = z.looseObject({
  guid: guidSchema,
  self: z.boolean(),
  achievement: achievementSchema,
});
export type AchievementEarnedData = z.infer<typeof achievementEarnedDataSchema>;

/**
 * `SMSG_ALL_ACHIEVEMENT_DATA`: everything already earned, sent to self once
 * during login. Only the completed block is decoded (the criteria-progress
 * block is consumed unserved), so `count` is the completed count.
 */
export const allAchievementDataSchema = z.looseObject({
  count: z.number(),
  achievements: z.array(achievementSchema),
});
export type AllAchievementData = z.infer<typeof allAchievementDataSchema>;

/**
 * `SMSG_ACTIVATETAXIREPLY`: the server's answer to `CMSG_ACTIVATETAXI`
 * (`activateTaxi`, or raw). `reply` is `ActivateTaxiReply`
 * (0 ok, 1 server error, 2 no such path, 3 not enough money, 4 too far away,
 * 5 no vendor nearby, 6 not visited, 7 busy, 8 mounted, 9 shapeshifted,
 * 10 moving, 11 same node, 12 not standing); `ok` is `reply === 0`. The flight
 * itself has no event — it is `taxiFlight` on self.
 */
export const activateTaxiReplyDataSchema = z.looseObject({
  reply: z.number(),
  ok: z.boolean(),
});
export type ActivateTaxiReplyData = z.infer<typeof activateTaxiReplyDataSchema>;

/**
 * One node of a flight master's window: the id the wire carries (a bit of
 * the taximask) and the name a client reads for it from its own
 * `TaxiNodes.dbc` — client-cache knowledge, the same class as area names.
 * `name` is absent when the module's copy of the table lacks the id.
 */
export const taxiNodeSchema = z.looseObject({
  nodeId: z.number(),
  name: z.string().optional(),
  /** The node's `TaxiNodes.dbc` position — what the client's flight map draws it at. Absent with `name` when the module has no row. */
  map: z.number().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  z: z.number().optional(),
});
export type TaxiNode = z.infer<typeof taxiNodeSchema>;

/**
 * `SMSG_SHOWTAXINODES`: the flight master's window, exactly as a client gets
 * it when the taxi gossip option is chosen — `showWindow` (the leading u32),
 * the flight master's `guid`, the node the master stands at (`currentNode`),
 * and the character's taximask (`mask`, 14 u32 words as on the wire) decoded
 * into `known`, the nodes this character has visited, each with the name and
 * map position the client's own `TaxiNodes.dbc` row gives it (what its flight
 * map draws). Nothing about routes or fares: the client learns those by
 * asking to fly (`activateTaxi`).
 */
export const showTaxiNodesDataSchema = z.looseObject({
  showWindow: z.boolean(),
  guid: guidSchema,
  currentNode: z.number(),
  currentNodeName: z.string().optional(),
  currentPos: z.looseObject({ map: z.number(), x: z.number(), y: z.number(), z: z.number() }).optional(),
  mask: z.array(z.number()),
  known: z.array(taxiNodeSchema),
});
export type ShowTaxiNodesData = z.infer<typeof showTaxiNodesDataSchema>;

/** `SMSG_TAXINODE_STATUS`: whether this character has discovered the node of the flight master `guid` (its map icon). */
export const taxiNodeStatusDataSchema = z.looseObject({
  guid: guidSchema,
  known: z.boolean(),
});
export type TaxiNodeStatusData = z.infer<typeof taxiNodeStatusDataSchema>;

/**
 * `SMSG_BINDER_CONFIRM`: the innkeeper (`guid`) asks "make this your home?"
 * after the bind gossip option. A client answers yes with
 * `CMSG_BINDER_ACTIVATE` (`bindAtInnkeeper` does; raw otherwise).
 */
export const binderConfirmDataSchema = z.looseObject({
  guid: guidSchema,
});
export type BinderConfirmData = z.infer<typeof binderConfirmDataSchema>;

/**
 * `SMSG_BINDPOINTUPDATE`: where the hearthstone goes — once at login and
 * again after every bind. `areaName` is the client's `AreaTable.dbc` text for
 * `areaId` (`""` when the table has no row).
 */
export const bindPointUpdateDataSchema = z.looseObject({
  x: z.number(),
  y: z.number(),
  z: z.number(),
  map: z.number(),
  areaId: z.number(),
  areaName: z.string(),
});
export type BindPointUpdateData = z.infer<typeof bindPointUpdateDataSchema>;

/** `SMSG_PLAYERBOUND`: the "your home is now …" line after a bind; `guid` is the binder. */
export const playerBoundDataSchema = z.looseObject({
  guid: guidSchema,
  areaId: z.number(),
  areaName: z.string(),
});
export type PlayerBoundData = z.infer<typeof playerBoundDataSchema>;

/** `SMSG_EXPLORATION_EXPERIENCE`: "Discovered <area>", with the XP it gave (0 at the level cap or for an area worth none). */
export const explorationExperienceDataSchema = z.looseObject({
  areaId: z.number(),
  areaName: z.string(),
  xp: z.number(),
});
export type ExplorationExperienceData = z.infer<typeof explorationExperienceDataSchema>;

/**
 * One faction row as the module serves it: the wire's reputation
 * index (`repListId`) and standing, joined to the client's `Faction.dbc`
 * (`factionId`, `name`) and the race/class base the client adds (`base`);
 * `reputation` is `base + standing`, the number the reputation pane shows.
 * `flags`/`visible`/`atWar` only ride the login packet.
 */
export const factionRowSchema = z.looseObject({
  repListId: z.number(),
  factionId: z.number().optional(),
  name: z.string().optional(),
  standing: z.number(),
  base: z.number().optional(),
  reputation: z.number().optional(),
  flags: z.number().optional(),
  visible: z.boolean().optional(),
  atWar: z.boolean().optional(),
});
export type FactionRow = z.infer<typeof factionRowSchema>;

/** `SMSG_INITIALIZE_FACTIONS`: the login reputation list (rows with a flag or a standing only). */
export const initializeFactionsDataSchema = z.looseObject({
  count: z.number(),
  factions: z.array(factionRowSchema),
});
export type InitializeFactionsData = z.infer<typeof initializeFactionsDataSchema>;

/** `SMSG_SET_FACTION_STANDING`: every faction whose standing changed; `showVisual` is the "reputation with X increased" line. */
export const setFactionStandingDataSchema = z.looseObject({
  showVisual: z.boolean(),
  factions: z.array(factionRowSchema),
});
export type SetFactionStandingData = z.infer<typeof setFactionStandingDataSchema>;

/** `SMSG_SET_FACTION_VISIBLE`: a faction appears in the reputation pane from now on. */
export const setFactionVisibleDataSchema = z.looseObject({
  repListId: z.number(),
  factionId: z.number().optional(),
  name: z.string().optional(),
});
export type SetFactionVisibleData = z.infer<typeof setFactionVisibleDataSchema>;

/**
 * `MSG_TALENT_WIPE_CONFIRM` from the server: the trainer (`guid`) asks
 * "unlearn all talents for `cost` copper?" after its unlearn gossip option.
 * A client answers yes by echoing the opcode with the guid (`resetTalents`
 * does; raw otherwise). `nothingToReset` is the refusal form (guid 0, cost
 * 0) the handler sends when there are no talents to reset or the money is
 * short.
 */
export const talentWipeConfirmDataSchema = z.looseObject({
  guid: guidSchema,
  cost: z.number(),
  nothingToReset: z.boolean(),
});
export type TalentWipeConfirmData = z.infer<typeof talentWipeConfirmDataSchema>;

/** One talent of the class tree as the talent frame draws it; `ranks` are the rank spells, `name` the first rank's Spell.dbc name. */
export const talentTreeTalentSchema = z.looseObject({
  talentId: z.number(),
  name: z.string().optional(),
  row: z.number(),
  col: z.number(),
  maxRank: z.number(),
  ranks: z.array(z.number()),
  dependsOn: z.number().optional(),
  dependsOnRank: z.number().optional(),
});
export type TalentTreeTalentData = z.infer<typeof talentTreeTalentSchema>;

/**
 * `WB_TALENT_TREE` (the answer to the `talent_tree` action): the character's
 * class talent tabs as the client reads them from its own Talent.dbc and
 * TalentTab.dbc — static; which ranks are learned is `SMSG_TALENTS_INFO`'s.
 */
export const talentTreeDataSchema = z.looseObject({
  class: z.number(),
  unspentPoints: z.number(),
  tabs: z.array(
    z.looseObject({
      tabId: z.number(),
      name: z.string().optional(),
      page: z.number(),
      talents: z.array(talentTreeTalentSchema),
    }),
  ),
});
export type TalentTreeData = z.infer<typeof talentTreeDataSchema>;

/** `map: -1` clears the release marker. */
export const deathReleaseLocDataSchema = z.looseObject({
  map: z.number(),
  x: z.number(),
  y: z.number(),
  z: z.number(),
});
export type DeathReleaseLocData = z.infer<typeof deathReleaseLocDataSchema>;

export const corpseReclaimDelayDataSchema = z.looseObject({ delayMs: z.number() });
export type CorpseReclaimDelayData = z.infer<typeof corpseReclaimDelayDataSchema>;

/**
 * Someone is resurrecting this dead character (`Spell::SendResurrectRequest`):
 * the caster, its name only for a creature caster (a player caster is named
 * by guid, as a client does), and whether accepting brings resurrection
 * sickness. Answered with `CMSG_RESURRECT_RESPONSE`.
 */
export const resurrectRequestDataSchema = z.looseObject({
  casterGuid: guidSchema,
  casterName: z.string().optional(),
  sickness: z.boolean(),
});
export type ResurrectRequestData = z.infer<typeof resurrectRequestDataSchema>;

/**
 * The server's answer to the ghost's `MSG_CORPSE_QUERY` (the module asks once
 * per death on the client's behalf; PROTOCOL.md "Death"). Position fields only
 * when `found`; `map`/x/y/z is where a client draws the corpse marker and
 * `corpseMap` the map the corpse is on — they differ only for a corpse inside
 * a dungeon, where the marker sits on the entrance.
 */
export const corpseQueryDataSchema = z.looseObject({
  found: z.boolean(),
  map: z.number().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  z: z.number().optional(),
  corpseMap: z.number().optional(),
});
export type CorpseQueryData = z.infer<typeof corpseQueryDataSchema>;

export const charDeleteDataSchema = z.looseObject({ result: z.number() });
export type CharDeleteData = z.infer<typeof charDeleteDataSchema>;

/**
 * A creature's movement, reduced to what a player perceives: where it is, where
 * it is heading, and how long it will take. The spline points are consumed by
 * the module and never served (module/PROTOCOL.md). A stopped creature sends
 * `stopped: true` and no destination.
 */
export const monsterMoveDataSchema = z.looseObject({
  guid: guidSchema,
  pos: z.looseObject({ x: z.number(), y: z.number(), z: z.number() }),
  destination: z.looseObject({ x: z.number(), y: z.number(), z: z.number() }).optional(),
  durationMs: z.number().optional(),
  stopped: z.boolean().optional(),
  /**
   * The spline that takes a passenger off its vehicle seat (`Unit::_ExitVehicle`,
   * `MoveSplineFlag::TransportExit`): for our own guid, how a client learns it
   * is off the seat. Absent from a module that predates it.
   */
  transportExit: z.boolean().optional(),
});
export type MonsterMoveData = z.infer<typeof monsterMoveDataSchema>;

/**
 * `SMSG_MONSTER_MOVE_TRANSPORT`: a spline in a transport's own frame
 * (`MoveSplineInit::Launch` for a unit aboard one). For our own guid with a
 * `seat` of 0 or more it is the boarding spline `Vehicle::AddPassenger`
 * launches onto a vehicle seat, the packet a client learns its vehicle and
 * seat from; `pos` and `destination` are seat-relative and never a world
 * position. `seat` is -1 on a transport's deck.
 */
export const monsterMoveTransportDataSchema = monsterMoveDataSchema.extend({
  transportGuid: guidSchema,
  seat: z.number(),
});
export type MonsterMoveTransportData = z.infer<typeof monsterMoveTransportDataSchema>;

/**
 * `SMSG_CLIENT_CONTROL_UPDATE` (`Player::SetClientControl`): which unit this
 * client moves and whether it may. A vehicle's driving seat or a possession
 * hands over the unit (`allowMove` true, the unit's guid); its end hands it
 * back (`allowMove` false for the unit, then true for our own guid); a fear or
 * confusion sends our own guid with `allowMove` false and then true. The module
 * answers it as a client does; this is the observation.
 */
export const clientControlUpdateDataSchema = z.looseObject({
  guid: guidSchema,
  allowMove: z.boolean(),
});
export type ClientControlUpdateData = z.infer<typeof clientControlUpdateDataSchema>;

const moveOpcodeSchemas = Object.fromEntries(
  MOVE_OPCODES.map((op) => [op, moveUpdateDataSchema]),
) as { [K in MoveOpcode]: typeof moveUpdateDataSchema };

/**
 * Opcode name -> decoded `data` schema. Add a row when PROTOCOL.md adds one;
 * nothing else in the SDK needs to change for the event to reach the stream.
 */
export const eventDataSchemas = {
  SMSG_AUTH_RESPONSE: authResponseDataSchema,
  SMSG_CHAR_ENUM: charEnumDataSchema,
  SMSG_CHAR_CREATE: charCreateDataSchema,
  SMSG_CHARACTER_LOGIN_FAILED: characterLoginFailedDataSchema,
  SMSG_LOGIN_VERIFY_WORLD: loginVerifyWorldDataSchema,
  SMSG_MOTD: motdDataSchema,
  SMSG_NOTIFICATION: notificationDataSchema,
  SMSG_NAME_QUERY_RESPONSE: nameQueryResponseDataSchema,
  SMSG_MESSAGECHAT: messageChatDataSchema,
  SMSG_CHAT_PLAYER_NOT_FOUND: chatPlayerNotFoundDataSchema,
  SMSG_EMOTE: emoteDataSchema,
  SMSG_TEXT_EMOTE: textEmoteDataSchema,
  SMSG_CHANNEL_NOTIFY: channelNotifyDataSchema,
  // movement / observation extension
  SMSG_UPDATE_OBJECT: updateObjectDataSchema,
  SMSG_DESTROY_OBJECT: destroyObjectDataSchema,
  SMSG_CREATURE_QUERY_RESPONSE: creatureQueryResponseDataSchema,
  SMSG_GAMEOBJECT_QUERY_RESPONSE: gameObjectQueryResponseDataSchema,
  WB_MOVE_PROGRESS: moveProgressDataSchema,
  WB_SESSION_STATE: sessionStateDataSchema,
  WB_REPLAY_DONE: replayDoneDataSchema,
  WB_AREA: areaDataSchema,
  WB_MOVE_RESULT: moveResultDataSchema,
  WB_RIDE_PROGRESS: rideProgressDataSchema,
  WB_SELF_MOVE: selfMoveDataSchema,
  WB_FLIGHT_STATE: flightStateDataSchema,
  WB_TRANSPORT_PROGRESS: transportProgressDataSchema,
  WB_PORTALS: portalsDataSchema,
  ...moveOpcodeSchemas,
  // map transfers
  SMSG_TRANSFER_PENDING: transferPendingDataSchema,
  SMSG_NEW_WORLD: newWorldDataSchema,
  SMSG_TRANSFER_ABORTED: transferAbortedDataSchema,
  // Bodiless: a dungeon portal refused a ghost whose corpse is not inside
  // that dungeon (MapMgr::PlayerCannotEnter); no transfer starts.
  SMSG_CORPSE_NOT_IN_INSTANCE: emptyDataSchema,
  SMSG_AREA_TRIGGER_MESSAGE: areaTriggerMessageDataSchema,
  // instances: saved instances (raw CMSG_REQUEST_RAID_INFO), resets (raw
  // CMSG_RESET_INSTANCES), the raid warnings and the difficulty
  SMSG_RAID_INSTANCE_INFO: raidInstanceInfoDataSchema,
  SMSG_INSTANCE_RESET: instanceMapDataSchema,
  SMSG_INSTANCE_RESET_FAILED: instanceResetFailedDataSchema,
  SMSG_UPDATE_INSTANCE_OWNERSHIP: updateInstanceOwnershipDataSchema,
  SMSG_UPDATE_LAST_INSTANCE: instanceMapDataSchema,
  // Bodiless (a u32 0 on the wire): the character was saved to this instance.
  SMSG_INSTANCE_SAVE_CREATED: emptyDataSchema,
  SMSG_RAID_INSTANCE_MESSAGE: raidInstanceMessageDataSchema,
  MSG_SET_DUNGEON_DIFFICULTY: setDifficultyDataSchema,
  MSG_SET_RAID_DIFFICULTY: setDifficultyDataSchema,
  // world states, weather, the game clock
  SMSG_INIT_WORLD_STATES: initWorldStatesDataSchema,
  SMSG_UPDATE_WORLD_STATE: updateWorldStateDataSchema,
  SMSG_WEATHER: weatherDataSchema,
  SMSG_LOGIN_SETTIMESPEED: loginSetTimeSpeedDataSchema,
  // own speed changes
  SMSG_FORCE_WALK_SPEED_CHANGE: forceSpeedChangeDataSchema,
  SMSG_FORCE_RUN_SPEED_CHANGE: forceSpeedChangeDataSchema,
  SMSG_FORCE_RUN_BACK_SPEED_CHANGE: forceSpeedChangeDataSchema,
  SMSG_FORCE_SWIM_SPEED_CHANGE: forceSpeedChangeDataSchema,
  SMSG_FORCE_SWIM_BACK_SPEED_CHANGE: forceSpeedChangeDataSchema,
  SMSG_FORCE_TURN_RATE_CHANGE: forceSpeedChangeDataSchema,
  SMSG_FORCE_FLIGHT_SPEED_CHANGE: forceSpeedChangeDataSchema,
  SMSG_FORCE_FLIGHT_BACK_SPEED_CHANGE: forceSpeedChangeDataSchema,
  SMSG_FORCE_PITCH_RATE_CHANGE: forceSpeedChangeDataSchema,
  // quest/combat extension — combat
  SMSG_ATTACKSTART: attackStartDataSchema,
  SMSG_ATTACKSTOP: attackStopDataSchema,
  SMSG_ATTACKERSTATEUPDATE: attackerStateUpdateDataSchema,
  // The two melee swing errors a client shows on screen, bodiless on the wire:
  // armed auto-attack, and the ready swing was refused for range or for facing.
  // The core latches them — one event per CHANGE of error state, none when the
  // error clears, and the latch resets only on a swing that lands or misses (or
  // at login), not on attackStop or a new target. So never read their absence
  // as "in range and facing": a second out-of-range attack sends nothing.
  SMSG_ATTACKSWING_NOTINRANGE: emptyDataSchema,
  SMSG_ATTACKSWING_BADFACING: emptyDataSchema,
  SMSG_SPELL_START: spellStartDataSchema,
  SMSG_SPELL_GO: spellGoDataSchema,
  SMSG_CAST_FAILED: castFailedDataSchema,
  // The angler's two errors, bodiless: used before a bite, and a bite missed.
  SMSG_FISH_NOT_HOOKED: emptyDataSchema,
  SMSG_FISH_ESCAPED: emptyDataSchema,
  SMSG_SPELL_FAILURE: spellFailureDataSchema,
  SMSG_SPELL_DELAYED: spellDelayedDataSchema,
  SMSG_PERIODICAURALOG: periodicAuraLogDataSchema,
  SMSG_SPELLNONMELEEDAMAGELOG: spellNonMeleeDamageLogDataSchema,
  SMSG_SPELLHEALLOG: spellHealLogDataSchema,
  SMSG_SPELLENERGIZELOG: spellEnergizeLogDataSchema,
  SMSG_SPELLORDAMAGE_IMMUNE: spellOrDamageImmuneDataSchema,
  SMSG_ENVIRONMENTAL_DAMAGE_LOG: environmentalDamageLogDataSchema,
  SMSG_SPELLDISPELLOG: spellDispelLogDataSchema,
  SMSG_SPELLSTEALLOG: spellDispelLogDataSchema,
  SMSG_DISPEL_FAILED: dispelFailedDataSchema,
  // threat lists
  SMSG_THREAT_UPDATE: threatUpdateDataSchema,
  SMSG_HIGHEST_THREAT_UPDATE: threatUpdateDataSchema,
  SMSG_THREAT_REMOVE: threatRemoveDataSchema,
  SMSG_THREAT_CLEAR: threatClearDataSchema,
  SMSG_AURA_UPDATE: auraUpdateDataSchema,
  SMSG_AURA_UPDATE_ALL: auraUpdateDataSchema,
  // class resources, channels, totems, mirror timers
  SMSG_UPDATE_COMBO_POINTS: updateComboPointsDataSchema,
  SMSG_CONVERT_RUNE: convertRuneDataSchema,
  MSG_CHANNEL_START: channelStartDataSchema,
  MSG_CHANNEL_UPDATE: channelUpdateDataSchema,
  SMSG_TOTEM_CREATED: totemCreatedDataSchema,
  SMSG_START_MIRROR_TIMER: startMirrorTimerDataSchema,
  SMSG_STOP_MIRROR_TIMER: stopMirrorTimerDataSchema,
  // progress
  SMSG_LOG_XPGAIN: logXpGainDataSchema,
  SMSG_PARTYKILLLOG: partyKillLogDataSchema,
  SMSG_LEVELUP_INFO: levelUpInfoDataSchema,
  SMSG_EXPLORATION_EXPERIENCE: explorationExperienceDataSchema,
  SMSG_ITEM_PUSH_RESULT: itemPushResultDataSchema,
  // quests and gossip
  SMSG_QUESTGIVER_STATUS: questGiverStatusDataSchema,
  SMSG_QUESTGIVER_STATUS_MULTIPLE: questGiverStatusMultipleDataSchema,
  SMSG_QUEST_QUERY_RESPONSE: questQueryResponseDataSchema,
  SMSG_QUEST_POI_QUERY_RESPONSE: questPoiQueryResponseDataSchema,
  SMSG_QUESTGIVER_QUEST_LIST: questGiverQuestListDataSchema,
  SMSG_QUESTGIVER_QUEST_DETAILS: questGiverQuestDetailsDataSchema,
  SMSG_QUESTGIVER_REQUEST_ITEMS: questGiverRequestItemsDataSchema,
  SMSG_QUESTGIVER_OFFER_REWARD: questGiverOfferRewardDataSchema,
  SMSG_QUESTGIVER_QUEST_COMPLETE: questGiverQuestCompleteDataSchema,
  SMSG_QUESTGIVER_QUEST_FAILED: questGiverQuestFailedDataSchema,
  SMSG_QUESTUPDATE_ADD_KILL: questUpdateAddKillDataSchema,
  SMSG_QUESTUPDATE_ADD_ITEM: questUpdateAddItemDataSchema,
  SMSG_QUESTUPDATE_COMPLETE: questUpdateQuestIdDataSchema,
  SMSG_QUESTUPDATE_FAILED: questUpdateQuestIdDataSchema,
  SMSG_QUESTLOG_FULL: emptyDataSchema,
  SMSG_QUESTGIVER_QUEST_INVALID: questGiverQuestInvalidDataSchema,
  SMSG_GOSSIP_MESSAGE: gossipMessageDataSchema,
  SMSG_GOSSIP_COMPLETE: emptyDataSchema,
  SMSG_NPC_TEXT_UPDATE: npcTextUpdateDataSchema,
  // loot, vendor, inventory
  SMSG_LOOT_RESPONSE: lootResponseDataSchema,
  SMSG_LOOT_REMOVED: lootRemovedDataSchema,
  SMSG_LOOT_MONEY_NOTIFY: lootMoneyNotifyDataSchema,
  SMSG_LOOT_CLEAR_MONEY: emptyDataSchema,
  SMSG_LOOT_RELEASE_RESPONSE: lootReleaseResponseDataSchema,
  // group loot rolls
  SMSG_LOOT_START_ROLL: lootStartRollDataSchema,
  SMSG_LOOT_ROLL: lootRollDataSchema,
  SMSG_LOOT_ROLL_WON: lootRollWonDataSchema,
  SMSG_LOOT_ALL_PASSED: lootAllPassedDataSchema,
  SMSG_LOOT_MASTER_LIST: lootMasterListDataSchema,
  // item text
  SMSG_READ_ITEM_OK: readItemDataSchema,
  SMSG_READ_ITEM_FAILED: readItemDataSchema,
  SMSG_PAGE_TEXT_QUERY_RESPONSE: pageTextQueryResponseDataSchema,
  SMSG_ITEM_TEXT_QUERY_RESPONSE: itemTextQueryResponseDataSchema,
  SMSG_LIST_INVENTORY: listInventoryDataSchema,
  SMSG_BUY_ITEM: buyItemDataSchema,
  SMSG_BUY_FAILED: buyFailedDataSchema,
  SMSG_SELL_ITEM: sellItemDataSchema,
  SMSG_SOCKET_GEMS_RESULT: socketGemsResultDataSchema,
  SMSG_ITEM_REFUND_INFO_RESPONSE: itemRefundInfoResponseDataSchema,
  SMSG_ITEM_REFUND_RESULT: itemRefundResultDataSchema,
  // trainers
  SMSG_TRAINER_LIST: trainerListDataSchema,
  SMSG_TRAINER_BUY_SUCCEEDED: trainerBuySucceededDataSchema,
  SMSG_TRAINER_BUY_FAILED: trainerBuyFailedDataSchema,
  SMSG_INVENTORY_CHANGE_FAILURE: inventoryChangeFailureDataSchema,
  SMSG_ITEM_QUERY_SINGLE_RESPONSE: itemQueryResponseDataSchema,
  // spellbook, cooldowns, talents
  SMSG_INITIAL_SPELLS: initialSpellsDataSchema,
  SMSG_LEARNED_SPELL: learnedSpellDataSchema,
  SMSG_REMOVED_SPELL: removedSpellDataSchema,
  SMSG_SUPERCEDED_SPELL: supersededSpellDataSchema,
  SMSG_SPELL_COOLDOWN: spellCooldownDataSchema,
  SMSG_COOLDOWN_EVENT: cooldownEventDataSchema,
  SMSG_CLEAR_COOLDOWN: cooldownEventDataSchema,
  SMSG_MODIFY_COOLDOWN: modifyCooldownDataSchema,
  SMSG_ITEM_COOLDOWN: itemCooldownDataSchema,
  SMSG_SET_FLAT_SPELL_MODIFIER: spellModifierDataSchema,
  SMSG_SET_PCT_SPELL_MODIFIER: spellModifierDataSchema,
  SMSG_TALENTS_INFO: talentsInfoDataSchema,
  MSG_TALENT_WIPE_CONFIRM: talentWipeConfirmDataSchema,
  WB_TALENT_TREE: talentTreeDataSchema,
  // reputation
  SMSG_INITIALIZE_FACTIONS: initializeFactionsDataSchema,
  SMSG_SET_FACTION_STANDING: setFactionStandingDataSchema,
  SMSG_SET_FACTION_VISIBLE: setFactionVisibleDataSchema,
  // pets
  SMSG_PET_SPELLS: petSpellsDataSchema,
  SMSG_PET_ACTION_FEEDBACK: petActionFeedbackDataSchema,
  SMSG_PET_TAME_FAILURE: petTameFailureDataSchema,
  SMSG_PET_CAST_FAILED: petCastFailedDataSchema,
  SMSG_PET_NAME_QUERY_RESPONSE: petNameQueryResponseDataSchema,
  SMSG_PET_NAME_INVALID: petNameInvalidDataSchema,
  // group, mail, bank, trade
  SMSG_GROUP_INVITE: groupInviteDataSchema,
  SMSG_GROUP_DECLINE: groupNameDataSchema,
  SMSG_GROUP_SET_LEADER: groupNameDataSchema,
  SMSG_GROUP_UNINVITE: emptyDataSchema,
  SMSG_GROUP_DESTROYED: emptyDataSchema,
  SMSG_PARTY_COMMAND_RESULT: partyCommandResultDataSchema,
  SMSG_GROUP_LIST: groupListDataSchema,
  SMSG_PARTY_MEMBER_STATS: partyMemberStatsDataSchema,
  SMSG_PARTY_MEMBER_STATS_FULL: partyMemberStatsDataSchema,
  SMSG_SHOW_MAILBOX: showFrameDataSchema,
  SMSG_RECEIVED_MAIL: emptyDataSchema,
  SMSG_SEND_MAIL_RESULT: sendMailResultDataSchema,
  SMSG_MAIL_LIST_RESULT: mailListResultDataSchema,
  MSG_AUCTION_HELLO: auctionHelloDataSchema,
  SMSG_AUCTION_COMMAND_RESULT: auctionCommandResultDataSchema,
  SMSG_AUCTION_LIST_RESULT: auctionListDataSchema,
  SMSG_AUCTION_OWNER_LIST_RESULT: auctionListDataSchema,
  SMSG_AUCTION_BIDDER_LIST_RESULT: auctionListDataSchema,
  SMSG_AUCTION_BIDDER_NOTIFICATION: auctionBidderNotificationDataSchema,
  SMSG_AUCTION_OWNER_NOTIFICATION: auctionOwnerNotificationDataSchema,
  SMSG_BATTLEFIELD_STATUS: battlefieldStatusDataSchema,
  SMSG_GROUP_JOINED_BATTLEGROUND: groupJoinedBattlegroundDataSchema,
  MSG_PVP_LOG_DATA: pvpLogDataSchema,
  SMSG_BATTLEGROUND_PLAYER_JOINED: battlegroundPlayerDataSchema,
  SMSG_BATTLEGROUND_PLAYER_LEFT: battlegroundPlayerDataSchema,
  SMSG_SHOW_BANK: showFrameDataSchema,
  SMSG_BUY_BANK_SLOT_RESULT: buyBankSlotResultDataSchema,
  SMSG_TRADE_STATUS: tradeStatusDataSchema,
  SMSG_TRADE_STATUS_EXTENDED: tradeStatusExtendedDataSchema,
  // achievements and flight paths
  SMSG_ACHIEVEMENT_EARNED: achievementEarnedDataSchema,
  SMSG_ALL_ACHIEVEMENT_DATA: allAchievementDataSchema,
  SMSG_ACTIVATETAXIREPLY: activateTaxiReplyDataSchema,
  SMSG_SHOWTAXINODES: showTaxiNodesDataSchema,
  SMSG_TAXINODE_STATUS: taxiNodeStatusDataSchema,
  // Bodiless: a flight path was learned.
  SMSG_NEW_TAXI_PATH: emptyDataSchema,
  // innkeeper bind
  SMSG_BINDER_CONFIRM: binderConfirmDataSchema,
  SMSG_BINDPOINTUPDATE: bindPointUpdateDataSchema,
  SMSG_PLAYERBOUND: playerBoundDataSchema,
  // client queries and proficiencies
  SMSG_PLAYED_TIME: playedTimeDataSchema,
  SMSG_QUERY_TIME_RESPONSE: queryTimeResponseDataSchema,
  SMSG_SET_PROFICIENCY: setProficiencyDataSchema,
  // death
  SMSG_DEATH_RELEASE_LOC: deathReleaseLocDataSchema,
  SMSG_CORPSE_RECLAIM_DELAY: corpseReclaimDelayDataSchema,
  SMSG_DURABILITY_DAMAGE_DEATH: emptyDataSchema,
  SMSG_RESURRECT_REQUEST: resurrectRequestDataSchema,
  MSG_CORPSE_QUERY: corpseQueryDataSchema,
  // session
  SMSG_CHAR_DELETE: charDeleteDataSchema,
  // creature movement
  SMSG_MONSTER_MOVE: monsterMoveDataSchema,
  // vehicles and possession: the boarding spline onto a seat, and whose
  // movement the client owns
  SMSG_MONSTER_MOVE_TRANSPORT: monsterMoveTransportDataSchema,
  SMSG_CLIENT_CONTROL_UPDATE: clientControlUpdateDataSchema,
} as const;

export type KnownOpcode = keyof typeof eventDataSchemas;

export const KNOWN_OPCODES = Object.keys(eventDataSchemas) as KnownOpcode[];

export function isKnownOpcode(opcode: string): opcode is KnownOpcode {
  return Object.hasOwn(eventDataSchemas, opcode);
}

const MOVE_OPCODE_SET = new Set<string>(MOVE_OPCODES);

/** True for any observed `MSG_MOVE_*` opcode: they all share one `data` shape. */
export function isMoveOpcode(opcode: string): opcode is MoveOpcode {
  return MOVE_OPCODE_SET.has(opcode);
}

/** The envelope every frame carries, before `data` is interpreted. */
export const eventEnvelopeSchema = z.looseObject({
  seq: z.number(),
  opcode: z.string(),
  opcodeId: z.number(),
  ts: z.number(),
  data: z.unknown(),
});
export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;

interface EventBase {
  readonly seq: number;
  readonly opcodeId: number;
  /** Unix epoch milliseconds, as the module stamped it. */
  readonly ts: number;
}

/** A whitelisted opcode whose `data` this SDK knows how to type. */
export type KnownEvent = {
  [K in KnownOpcode]: EventBase & {
    readonly opcode: K;
    readonly data: z.infer<(typeof eventDataSchemas)[K]> | DecodeErrorData;
  };
}[KnownOpcode];

/**
 * A well-formed frame carrying an opcode this SDK revision does not know, or a
 * known opcode whose `data` failed validation. Never dropped: the model can
 * still see that something happened.
 */
export interface UnknownEvent extends EventBase {
  readonly opcode: string;
  readonly data: unknown;
  /** Set when the opcode *is* whitelisted but `data` did not match its schema. */
  readonly schemaError?: string;
}

/** Any event that came off the wire. */
export type GameEvent = KnownEvent | UnknownEvent;

/**
 * Narrow an event to one opcode's decoded shape.
 *
 * Needed because `UnknownEvent.opcode` is `string`, so a plain
 * `event.opcode === "SMSG_MESSAGECHAT"` comparison cannot exclude it and
 * `data` stays `unknown`. Returns false for an event whose payload failed this
 * SDK revision's schema, so a caller that narrows is guaranteed real fields.
 */
export function isEvent<K extends KnownOpcode>(
  event: { readonly opcode: string; readonly data: unknown },
  opcode: K,
): event is Extract<KnownEvent, { opcode: K }> {
  if (event.opcode !== opcode) return false;
  const schemaError = (event as { schemaError?: string }).schemaError;
  return schemaError === undefined;
}

/** True when `data` is the module's decode-failure marker. */
export function isDecodeError(data: unknown): data is DecodeErrorData {
  return typeof data === "object" && data !== null && (data as { decodeError?: unknown }).decodeError === true;
}

export type ParseEventResult =
  | { ok: true; event: GameEvent }
  | { ok: false; error: string };

/**
 * Turn one WebSocket text frame into a typed event.
 *
 * Only a malformed *envelope* is a failure. A bad `data` payload downgrades the
 * event to `UnknownEvent` with `schemaError` set, because losing the fact that
 * the packet arrived is worse than losing its fields.
 */
export function parseEventFrame(text: string): ParseEventResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `frame is not JSON: ${String(e)}` };
  }
  const envelope = eventEnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    return { ok: false, error: `frame envelope invalid: ${envelope.error.message}` };
  }
  const { seq, opcode, opcodeId, ts, data } = envelope.data;

  if (isDecodeError(data)) {
    return {
      ok: true,
      event: { seq, opcode, opcodeId, ts, data: { decodeError: true } } as GameEvent,
    };
  }
  if (!isKnownOpcode(opcode)) {
    return { ok: true, event: { seq, opcode, opcodeId, ts, data } };
  }
  const decoded = eventDataSchemas[opcode].safeParse(data);
  if (!decoded.success) {
    return {
      ok: true,
      event: { seq, opcode, opcodeId, ts, data, schemaError: decoded.error.message },
    };
  }
  return {
    ok: true,
    event: { seq, opcode, opcodeId, ts, data: decoded.data } as GameEvent,
  };
}

/**
 * Wire protocol of the shared social surface: pets, group, mail, bank, trade,
 * group loot rolls and item text.
 *
 * Split out of `protocol.ts` along the banners the two files already shared;
 * the same seam splits `state.ts` / `state-social.ts` and the two stay paired.
 * The rules of `protocol.ts` apply unchanged here: every `data` shape is a
 * loose object, and this is still the external boundary where Zod is used.
 *
 * It imports `guidSchema` from `./guid`, never from `./protocol`:
 * `protocol.ts` names these schemas in `eventDataSchemas`, so the arrow
 * between the two files points only one way and there is no evaluation cycle.
 * `protocol.ts` re-exports everything here, so `./protocol` still names it.
 */

import { z } from "zod";

import { guidSchema } from "./guid";
import { withCastReason } from "./spell-cast-result";

// ------------------------------------------------------------------ pets

/**
 * What a client times a spell's cooldowns from: the raw columns of its own
 * Spell.dbc row and its SpellCategory.dbc flags, each absent when zero
 * (module/PROTOCOL.md, "Spellbook, cooldowns, talents"). `cooldowns.ts` reads
 * them; no surface shows them.
 */
export const clientCooldownSchema = z.looseObject({
  recoveryMs: z.number().optional(),
  category: z.number().optional(),
  categoryRecoveryMs: z.number().optional(),
  categoryFlags: z.number().optional(),
  startRecoveryMs: z.number().optional(),
  startRecoveryCategory: z.number().optional(),
  family: z.number().optional(),
  familyFlags: z.array(z.number()).optional(),
  dmgClass: z.number().optional(),
  attributes: z.number().optional(),
  attributesEx3: z.number().optional(),
  attributesEx6: z.number().optional(),
});
export type ClientCooldown = z.infer<typeof clientCooldownSchema>;

/** The fields only the timers read, for a reader of events that leaves them to `state.cooldowns()`. */
export const COOLDOWN_FACT_FIELDS: ReadonlySet<string> = new Set(["clientCooldown", "castItemGuid", "triggered"]);
/** The same on an item's use effect in its template. */
export const ITEM_USE_FACT_FIELDS: ReadonlySet<string> = new Set(["clientCooldown", "cooldownMs", "category", "categoryCooldownMs"]);

/** One button of the pet action bar as `SMSG_PET_SPELLS` carries it. */
export const petActionBarButtonSchema = z.looseObject({
  slot: z.number(),
  /** The wire's button type byte: 0x07 a command, 0x06 a react state, 0x01/0x81/0xC1 a spell (passive / castable / autocast). */
  type: z.number(),
  /** `CommandStates`: 0 stay, 1 follow, 2 attack, 3 abandon. */
  command: z.number().optional(),
  /** `ReactStates`: 0 passive, 1 defensive, 2 aggressive. */
  reaction: z.number().optional(),
  spellId: z.number().optional(),
  autocast: z.boolean().optional(),
  rank: z.number().optional(),
  name: z.string().optional(),
  clientCooldown: clientCooldownSchema.optional(),
});
export type PetActionBarButton = z.infer<typeof petActionBarButtonSchema>;

/** One spell of the pet's book; `active` is the wire's autocast byte (0xC1 on, 0x81 off, 0x01 passive). */
export const petSpellSchema = z.looseObject({
  spellId: z.number(),
  active: z.number(),
  autocast: z.boolean(),
  rank: z.number().optional(),
  name: z.string().optional(),
  clientCooldown: clientCooldownSchema.optional(),
});
export type PetSpell = z.infer<typeof petSpellSchema>;

/**
 * `SMSG_PET_SPELLS`: the pet control bar. `removed: true` (guid `"0"`, nothing
 * else) is the bar going away — the pet died, was dismissed or abandoned.
 * Otherwise the pet's guid, its creature family, `durationMs` (0 permanent),
 * the react and command states, the ten action-bar buttons, its spellbook and
 * its cooldowns. Spell names are Spell.dbc knowledge, as in the spellbook.
 */
export const petSpellsDataSchema = z.looseObject({
  guid: guidSchema,
  removed: z.boolean(),
  family: z.number().optional(),
  durationMs: z.number().optional(),
  reactState: z.number().optional(),
  commandState: z.number().optional(),
  flags: z.number().optional(),
  actionBar: z.array(petActionBarButtonSchema).optional(),
  spells: z.array(petSpellSchema).optional(),
  cooldowns: z.array(z.looseObject({ spellId: z.number(), category: z.number(), cooldownMs: z.number(), categoryCooldownMs: z.number() })).optional(),
});
export type PetSpellsData = z.infer<typeof petSpellsDataSchema>;

/** `SMSG_PET_ACTION_FEEDBACK`: 1 the pet is dead, 2 nothing to attack, 3 cannot attack that target. */
export const petActionFeedbackDataSchema = z.looseObject({ feedback: z.number() });
export type PetActionFeedbackData = z.infer<typeof petActionFeedbackDataSchema>;

/** `SMSG_PET_TAME_FAILURE`: a `PetTameFailure` code (`petTameFailureText` names them). */
export const petTameFailureDataSchema = z.looseObject({ result: z.number() });
export type PetTameFailureData = z.infer<typeof petTameFailureDataSchema>;

/**
 * `SMSG_PET_CAST_FAILED`: the `SMSG_CAST_FAILED` shape for a spell the pet was
 * told to cast, with the same `reason` naming the SpellCastResult code.
 */
export const petCastFailedDataSchema = z
  .looseObject({
    spellId: z.number(),
    result: z.number(),
    rank: z.number().optional(),
    name: z.string().optional(),
  })
  .transform(withCastReason);
export type PetCastFailedData = z.infer<typeof petCastFailedDataSchema>;

/** `SMSG_PET_NAME_QUERY_RESPONSE`: the given name for a pet number (the module asked when the pet came into view). */
export const petNameQueryResponseDataSchema = z.looseObject({
  petNumber: z.number(),
  found: z.boolean(),
  name: z.string().optional(),
});
export type PetNameQueryResponseData = z.infer<typeof petNameQueryResponseDataSchema>;

/** `SMSG_PET_NAME_INVALID`: a rename the server refused, with its `PetNameInvalidReason`. */
export const petNameInvalidDataSchema = z.looseObject({ reason: z.number(), name: z.string() });
export type PetNameInvalidData = z.infer<typeof petNameInvalidDataSchema>;

// ----------------------------------------------------------------- group

/** `SMSG_GROUP_INVITE`: `canAccept` true is an invitation from `inviterName`; false is the "already grouped" notice. */
export const groupInviteDataSchema = z.looseObject({ canAccept: z.boolean(), inviterName: z.string() });
export type GroupInviteData = z.infer<typeof groupInviteDataSchema>;

/** `SMSG_GROUP_DECLINE` (they declined) and `SMSG_GROUP_SET_LEADER` (the new leader), both by name. */
export const groupNameDataSchema = z.looseObject({ name: z.string() });
export type GroupNameData = z.infer<typeof groupNameDataSchema>;

/** `SMSG_PARTY_COMMAND_RESULT`: the server's verdict on a party operation (`partyResultText` names `result`). */
export const partyCommandResultDataSchema = z.looseObject({
  /** 0 invite, 1 uninvite, 2 leave, 4 swap. */
  operation: z.number(),
  name: z.string(),
  result: z.number(),
  value: z.number(),
});
export type PartyCommandResultData = z.infer<typeof partyCommandResultDataSchema>;

export const groupMemberSchema = z.looseObject({
  name: z.string(),
  guid: guidSchema,
  online: z.boolean(),
  subGroup: z.number(),
  flags: z.number(),
  roles: z.number(),
});
export type GroupMemberData = z.infer<typeof groupMemberSchema>;

/**
 * `SMSG_GROUP_LIST`: the party as the server last sent it — the *other*
 * members (never self), the leader, and the loot settings. `left: true` is
 * the "you are no longer in a group" form.
 */
export const groupListDataSchema = z.looseObject({
  groupType: z.number(),
  left: z.boolean(),
  raid: z.boolean(),
  subGroup: z.number(),
  memberFlags: z.number(),
  roles: z.number(),
  groupGuid: guidSchema,
  counter: z.number(),
  members: z.array(groupMemberSchema),
  leaderGuid: guidSchema,
  lootMethod: z.number().optional(),
  looterGuid: guidSchema.optional(),
  lootThreshold: z.number().optional(),
  dungeonDifficulty: z.number().optional(),
  raidDifficulty: z.number().optional(),
});
export type GroupListData = z.infer<typeof groupListDataSchema>;

/** One aura slot as `SMSG_PARTY_MEMBER_STATS[_FULL]` carries it; `spellId` 0 clears the slot (a delta only). */
export const partyMemberAuraSchema = z.looseObject({
  slot: z.number(),
  spellId: z.number(),
  flags: z.number(),
  name: z.string().optional(),
});
export type PartyMemberAuraData = z.infer<typeof partyMemberAuraSchema>;

/**
 * `SMSG_PARTY_MEMBER_STATS` / `_FULL`: the party frame of a member out of
 * sight. `mask` is the wire's `GROUP_UPDATE_FLAG_*`; each field is present
 * only when its bit was set, so a delta carries only what changed. `status`
 * is `MEMBER_STATUS_*`; `x`/`y` are whole yards with no map; `full` is the
 * answer to `CMSG_REQUEST_PARTY_MEMBER_STATS`, whose auras are the complete
 * list and whose `powerType` is absent for mana.
 */
export const partyMemberStatsDataSchema = z.looseObject({
  guid: guidSchema,
  full: z.boolean(),
  mask: z.number(),
  status: z.number().optional(),
  health: z.number().optional(),
  maxHealth: z.number().optional(),
  powerType: z.number().optional(),
  power: z.number().optional(),
  maxPower: z.number().optional(),
  level: z.number().optional(),
  zoneId: z.number().optional(),
  zoneName: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  auras: z.array(partyMemberAuraSchema).optional(),
});
export type PartyMemberStatsData = z.infer<typeof partyMemberStatsDataSchema>;

// ------------------------------------------------------------------ mail

/** `SMSG_SHOW_MAILBOX` / `SMSG_SHOW_BANK`: the frame opened for this guid. */
export const showFrameDataSchema = z.looseObject({ guid: guidSchema });
export type ShowFrameData = z.infer<typeof showFrameDataSchema>;

/**
 * `SMSG_SEND_MAIL_RESULT`: `action` 0 send, 1 money taken, 2 item taken, 3
 * returned, 4 deleted, 5 made permanent; `result` 0 ok, else a
 * `MailResponseResult` (`mailResultText` names them); `inventoryResult` when
 * the result is an equip error.
 */
export const sendMailResultDataSchema = z.looseObject({
  mailId: z.number(),
  action: z.number(),
  result: z.number(),
  inventoryResult: z.number().optional(),
  itemGuidLow: z.number().optional(),
  count: z.number().optional(),
});
export type SendMailResultData = z.infer<typeof sendMailResultDataSchema>;

export const mailItemSchema = z.looseObject({
  index: z.number(),
  /** The low guid `takeMailItem` sends back (`CMSG_MAIL_TAKE_ITEM`). */
  itemGuidLow: z.number(),
  itemId: z.number(),
  count: z.number(),
});
export type MailItemData = z.infer<typeof mailItemSchema>;

export const mailEntrySchema = z.looseObject({
  mailId: z.number(),
  /** 0 a player (`senderGuid`), else a creature / gameobject / auction / calendar source (`senderId`). */
  type: z.number(),
  senderGuid: guidSchema.optional(),
  senderId: z.number().optional(),
  cod: z.number(),
  stationery: z.number(),
  money: z.number(),
  flags: z.number(),
  read: z.boolean(),
  daysLeft: z.number(),
  templateId: z.number(),
  subject: z.string(),
  body: z.string(),
  items: z.array(mailItemSchema),
});
export type MailEntryData = z.infer<typeof mailEntrySchema>;

/** `SMSG_MAIL_LIST_RESULT`: the inbox as the mailbox lists it (`total` counts mails the packet could not fit too). */
export const mailListResultDataSchema = z.looseObject({
  total: z.number(),
  count: z.number(),
  mails: z.array(mailEntrySchema),
});
export type MailListResultData = z.infer<typeof mailListResultDataSchema>;

/** `SMSG_BUY_BANK_SLOT_RESULT`: 0 failed (too many), 1 not enough money, 2 not a banker, 3 bought. */
export const buyBankSlotResultDataSchema = z.looseObject({ result: z.number() });
export type BuyBankSlotResultData = z.infer<typeof buyBankSlotResultDataSchema>;

// --------------------------------------------------------------- auction

/** `MSG_AUCTION_HELLO`: the auction house opened at `guid`; the percentages are the client's `AuctionHouse.dbc` row for `houseId`. */
export const auctionHelloDataSchema = z.looseObject({
  guid: guidSchema,
  houseId: z.number(),
  enabled: z.boolean(),
  depositPercent: z.number().optional(),
  cutPercent: z.number().optional(),
});
export type AuctionHelloData = z.infer<typeof auctionHelloDataSchema>;

/** `SMSG_AUCTION_COMMAND_RESULT`: `action` 0 sell, 1 cancel, 2 bid or buyout; `error` an `AuctionError` (`auctionErrorText` names them), 0 ok. A refusal carries `auctionId` 0. */
export const auctionCommandResultDataSchema = z.looseObject({
  auctionId: z.number(),
  action: z.number(),
  error: z.number(),
});
export type AuctionCommandResultData = z.infer<typeof auctionCommandResultDataSchema>;

/** One listed auction. `bid` 0 is no bid yet, `buyout` 0 none, `minIncrement` the least raise over `bid`. */
export const auctionRowSchema = z.looseObject({
  auctionId: z.number(),
  itemId: z.number(),
  count: z.number(),
  randomPropertyId: z.number().optional(),
  suffixName: z.string().optional(),
  suffixFactor: z.number().optional(),
  enchants: z.array(z.looseObject({ slot: z.number(), enchantId: z.number(), text: z.string().optional() })).optional(),
  ownerGuid: guidSchema,
  startBid: z.number(),
  minIncrement: z.number(),
  buyout: z.number(),
  timeLeftMs: z.number(),
  bidderGuid: guidSchema,
  bid: z.number(),
});
export type AuctionRowData = z.infer<typeof auctionRowSchema>;

/** The three auction lists (`SMSG_AUCTION_LIST_RESULT`, `_OWNER_LIST_RESULT`, `_BIDDER_LIST_RESULT`): `count` rows in the packet, `total` matches in the house. */
export const auctionListDataSchema = z.looseObject({
  count: z.number(),
  total: z.number(),
  searchDelayMs: z.number(),
  truncated: z.boolean(),
  auctions: z.array(auctionRowSchema),
});
export type AuctionListData = z.infer<typeof auctionListDataSchema>;

/** `SMSG_AUCTION_BIDDER_NOTIFICATION`: outbid (the new bidder and bid), or won (this character's own guid, `bid` 0). */
export const auctionBidderNotificationDataSchema = z.looseObject({
  houseId: z.number(),
  auctionId: z.number(),
  bidderGuid: guidSchema,
  bid: z.number(),
  minIncrement: z.number(),
  itemId: z.number(),
});
export type AuctionBidderNotificationData = z.infer<typeof auctionBidderNotificationDataSchema>;

/** `SMSG_AUCTION_OWNER_NOTIFICATION`: an own auction sold for `bid`, or expired unsold (`bid` 0). */
export const auctionOwnerNotificationDataSchema = z.looseObject({
  auctionId: z.number(),
  bid: z.number(),
  itemId: z.number(),
});
export type AuctionOwnerNotificationData = z.infer<typeof auctionOwnerNotificationDataSchema>;

// ----------------------------------------------------------------- arena

/** `SMSG_BATTLEFIELD_STATUS`: one queue slot. `status` 0 is an empty slot and carries nothing else; 1 waiting, 2 invited, 3 in the match. */
export const battlefieldStatusDataSchema = z.looseObject({
  slot: z.number(),
  status: z.number(),
  arenaType: z.number().optional(),
  arena: z.boolean().optional(),
  bgTypeId: z.number().optional(),
  rated: z.boolean().optional(),
  averageWaitMs: z.number().optional(),
  waitedMs: z.number().optional(),
  map: z.number().optional(),
  mapName: z.string().optional(),
  inviteLeftMs: z.number().optional(),
  /** 0 while the match runs; once it has ended, until everyone is sent back. */
  closesInMs: z.number().optional(),
  /** Since the preparation began. */
  elapsedMs: z.number().optional(),
  /** 1 gold, 0 green. */
  arenaFaction: z.number().optional(),
});
export type BattlefieldStatusData = z.infer<typeof battlefieldStatusDataSchema>;

/** `SMSG_GROUP_JOINED_BATTLEGROUND`: the verdict on a join; 0 and below is a refusal (`arenaJoinText` names them). */
export const groupJoinedBattlegroundDataSchema = z.looseObject({ result: z.number() });
export type GroupJoinedBattlegroundData = z.infer<typeof groupJoinedBattlegroundDataSchema>;

/** `MSG_PVP_LOG_DATA`: an arena's scoreboard as the match ends. `winner` 0 green, 1 gold, 2 neither. */
export const pvpLogDataSchema = z.looseObject({
  ended: z.boolean(),
  winner: z.number().optional(),
  teams: z.array(z.looseObject({ arenaFaction: z.number(), name: z.string(), ratingLost: z.number(), ratingGained: z.number(), matchmakerRating: z.number() })),
  players: z.array(z.looseObject({ guid: guidSchema, arenaFaction: z.number(), killingBlows: z.number(), damage: z.number(), healing: z.number() })),
});
export type PvpLogData = z.infer<typeof pvpLogDataSchema>;

/** `SMSG_BATTLEGROUND_PLAYER_JOINED` / `_LEFT`: a player of the character's own side. */
export const battlegroundPlayerDataSchema = z.looseObject({ guid: guidSchema });

// ----------------------------------------------------------------- trade

/** `SMSG_TRADE_STATUS`: a `TradeStatus` code (`tradeStatusText` names them) with the fields that status carries. */
export const tradeStatusDataSchema = z.looseObject({
  status: z.number(),
  traderGuid: guidSchema.optional(),
  inventoryResult: z.number().optional(),
  targetError: z.boolean().optional(),
  limitedItemId: z.number().optional(),
  slot: z.number().optional(),
});
export type TradeStatusData = z.infer<typeof tradeStatusDataSchema>;

/** `SMSG_TRADE_STATUS_EXTENDED`: one side of the trade window (`theirs` says whose); slot 6 is the "will not be traded" slot. */
export const tradeStatusExtendedDataSchema = z.looseObject({
  theirs: z.boolean(),
  money: z.number(),
  spellId: z.number(),
  items: z.array(z.looseObject({ slot: z.number(), itemId: z.number(), count: z.number(), wrapped: z.boolean() })),
});
export type TradeStatusExtendedData = z.infer<typeof tradeStatusExtendedDataSchema>;

/** `result` is an InventoryResult code; the SDK does not name them. */
export const inventoryChangeFailureDataSchema = z.looseObject({
  result: z.number(),
  itemGuid: guidSchema.optional(),
  itemGuid2: guidSchema.optional(),
  requiredLevel: z.number().optional(),
});
export type InventoryChangeFailureData = z.infer<typeof inventoryChangeFailureDataSchema>;

/** One `(statType, value)` pair of an item's stat list (`ItemModType` ids: 3 agility, 4 strength, 5 intellect, 6 spirit, 7 stamina, ...). */
export const itemStatSchema = z.looseObject({
  type: z.number(),
  value: z.number(),
});
export type ItemStat = z.infer<typeof itemStatSchema>;

/** One damage range of a weapon; `type` is the school (0 physical). Zero ranges are not served. */
export const itemDamageSchema = z.looseObject({
  min: z.number(),
  max: z.number(),
  type: z.number(),
});
export type ItemDamage = z.infer<typeof itemDamageSchema>;

/**
 * One of an item's spell slots; `trigger` 0 on use, 1 on equip, 2 chance on
 * hit, 5 learn. Empty slots are not served. A use effect carries the item's
 * own cooldown for it, and the spell's `clientCooldown`.
 */
export const itemSpellSchema = z.looseObject({
  spellId: z.number(),
  trigger: z.number(),
  charges: z.number(),
  name: z.string().optional(),
  cooldownMs: z.number().optional(),
  category: z.number().optional(),
  categoryCooldownMs: z.number().optional(),
  clientCooldown: clientCooldownSchema.optional(),
});
export type ItemSpell = z.infer<typeof itemSpellSchema>;

/**
 * `SMSG_ITEM_QUERY_SINGLE_RESPONSE`: the item template as the tooltip shows
 * it. Everything past `subClass` is absent from older modules' events.
 */
export const itemQueryResponseDataSchema = z.looseObject({
  itemId: z.number(),
  found: z.boolean(),
  name: z.string().optional(),
  quality: z.number().optional(),
  inventoryType: z.number().optional(),
  buyPrice: z.number().optional(),
  sellPrice: z.number().optional(),
  itemLevel: z.number().optional(),
  requiredLevel: z.number().optional(),
  class: z.number().optional(),
  subClass: z.number().optional(),
  requiredSkill: z.number().optional(),
  requiredSkillRank: z.number().optional(),
  requiredSkillName: z.string().optional(),
  requiredSpell: z.number().optional(),
  requiredReputationFaction: z.number().optional(),
  requiredReputationRank: z.number().optional(),
  requiredReputationFactionName: z.string().optional(),
  maxCount: z.number().optional(),
  stackable: z.number().optional(),
  containerSlots: z.number().optional(),
  stats: z.array(itemStatSchema).optional(),
  damage: z.array(itemDamageSchema).optional(),
  armor: z.number().optional(),
  resistances: z.record(z.string(), z.number()).optional(),
  speedMs: z.number().optional(),
  spells: z.array(itemSpellSchema).optional(),
  bonding: z.number().optional(),
  description: z.string().optional(),
  startQuest: z.number().optional(),
  /** The item's first page (PageText id) when it can be read; absent otherwise. */
  pageText: z.number().optional(),
  block: z.number().optional(),
  maxDurability: z.number().optional(),
});
export type ItemQueryResponseData = z.infer<typeof itemQueryResponseDataSchema>;

// ------------------------------------------------------ group loot rolls

/**
 * `SMSG_LOOT_START_ROLL`: a roll frame opened for one over-threshold item on
 * a group-looted corpse. `rollGuid` is the fresh guid the core minted for the
 * roll (what `CMSG_LOOT_ROLL` names); `countdownMs` is how long the frame
 * stays open. Pass is always allowed; need/greed/disenchant are per the mask.
 */
export const lootStartRollDataSchema = z.looseObject({
  rollGuid: guidSchema,
  slot: z.number(),
  itemId: z.number(),
  count: z.number(),
  countdownMs: z.number(),
  voteMask: z.number(),
  canNeed: z.boolean(),
  canGreed: z.boolean(),
  canDisenchant: z.boolean(),
});
export type LootStartRollData = z.infer<typeof lootStartRollDataSchema>;

/**
 * `SMSG_LOOT_ROLL`: one counted vote. `roll` 1-100, or 128 for a pass; `rollType` 0 pass, 1 need, 2 greed, 3 disenchant.
 * `rollGuid` is "0" on every counted vote: the core writes `ObjectGuid::Empty`
 * there (`Group::CountRollVote` / `CountTheRoll`), and only the automatic pass
 * at the roll's start carries the item's guid. `slot` and `itemId` name the
 * roll, as they do for the client.
 */
export const lootRollDataSchema = z.looseObject({
  rollGuid: guidSchema,
  slot: z.number(),
  playerGuid: guidSchema,
  itemId: z.number(),
  roll: z.number(),
  rollType: z.number(),
  autoPass: z.boolean(),
});
export type LootRollData = z.infer<typeof lootRollDataSchema>;

/** `SMSG_LOOT_ROLL_WON`: the roll is decided; the item goes to `winnerGuid`. `rollGuid` is always "0" (`Group::CountTheRoll`); `slot` and `itemId` name the roll. */
export const lootRollWonDataSchema = z.looseObject({
  rollGuid: guidSchema,
  slot: z.number(),
  itemId: z.number(),
  winnerGuid: guidSchema,
  roll: z.number(),
  rollType: z.number(),
});
export type LootRollWonData = z.infer<typeof lootRollWonDataSchema>;

/** `SMSG_LOOT_ALL_PASSED`: everyone passed; the item stays on the corpse for whoever loots it. */
export const lootAllPassedDataSchema = z.looseObject({
  rollGuid: guidSchema,
  slot: z.number(),
  itemId: z.number(),
});
export type LootAllPassedData = z.infer<typeof lootAllPassedDataSchema>;

/** `SMSG_LOOT_MASTER_LIST`: who the master looter may assign an item to. */
export const lootMasterListDataSchema = z.looseObject({
  looters: z.array(z.looseObject({ guid: guidSchema })),
});
export type LootMasterListData = z.infer<typeof lootMasterListDataSchema>;

// ------------------------------------------------------------ item text

/** `SMSG_READ_ITEM_OK` / `SMSG_READ_ITEM_FAILED`: the item a `CMSG_READ_ITEM` named. */
export const readItemDataSchema = z.looseObject({ guid: guidSchema });
export type ReadItemData = z.infer<typeof readItemDataSchema>;

/** `SMSG_PAGE_TEXT_QUERY_RESPONSE`: one page of a book or letter; `nextPageId` 0 is the last page. */
export const pageTextQueryResponseDataSchema = z.looseObject({
  pageId: z.number(),
  text: z.string(),
  nextPageId: z.number(),
});
export type PageTextQueryResponseData = z.infer<typeof pageTextQueryResponseDataSchema>;

/** `SMSG_ITEM_TEXT_QUERY_RESPONSE`: the player-written text on a carried item (a mailed letter), or `found: false`. */
export const itemTextQueryResponseDataSchema = z.looseObject({
  found: z.boolean(),
  guid: guidSchema.optional(),
  text: z.string().optional(),
});
export type ItemTextQueryResponseData = z.infer<typeof itemTextQueryResponseDataSchema>;

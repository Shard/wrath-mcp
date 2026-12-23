/**
 * The state cache's shared social surface: pets, group, mail, bank, trade,
 * group loot rolls and item text.
 *
 * The read shapes the model sees for that surface, plus the client's own text
 * for the result codes those packets carry. Split out of `state.ts` along the
 * banners the seam already carried, on the same line as
 * `protocol.ts` / `protocol-social.ts` so the two halves stay paired; the
 * folding and the readers themselves stay on `StateCache`, which owns the
 * private fields they read.
 *
 * The arrow back into `state.ts` is type-only (`BagSlotItem`, `WornBag`), so
 * unlike the protocol half there is no evaluation order to get wrong.
 * `state.ts` re-exports everything here, so `./state` still names it.
 */

import type { PetActionBarButton } from "./protocol";
import type { GuidKey } from "./guid";
import type { BagSlotItem, SpellCooldown, WornBag } from "./state";

// ------------------------------------------------------------------ pets

/** The pet's react state, as the pet frame labels it. */
export type PetReaction = "passive" | "defensive" | "aggressive";
/** The pet's standing order, as the pet frame labels it. */
export type PetCommand = "stay" | "follow" | "attack" | "abandon";

/** One spell of the pet's book, with its name and whether it autocasts. */
export interface PetSpellEntry {
  readonly spellId: number;
  readonly name: string | undefined;
  readonly rank: number | undefined;
  readonly autocast: boolean;
  /** True for a passive (never cast) ability. */
  readonly passive: boolean;
}

/**
 * The pet as the pet frame shows it: the control bar from the last
 * `SMSG_PET_SPELLS`, joined at read time to the pet's own unit in view (level,
 * health, power, the creature template's name) and to the given name the
 * server answered for its pet number (`SMSG_PET_NAME_QUERY_RESPONSE`).
 * `undefined` when there is no control bar — no pet, or it died / was
 * dismissed and the server removed the bar.
 */
export interface PetState {
  readonly guid: GuidKey;
  /** The given name ("Fluffy"; a warlock demon's is its creature name), when the name query has answered. */
  readonly name: string | undefined;
  /** The creature template's name ("Imp", "Wolf"), when the creature query has answered. */
  readonly creatureName: string | undefined;
  readonly entry: number | undefined;
  readonly level: number | undefined;
  readonly health: number | undefined;
  readonly maxHealth: number | undefined;
  readonly power: number | undefined;
  readonly maxPower: number | undefined;
  /** `true` only when health was observed and is 0. */
  readonly dead: boolean | undefined;
  /** Whether the pet's unit is currently in view (its update blocks are what level/health come from). */
  readonly inView: boolean;
  /** CreatureFamily.dbc id (1 wolf, 2 cat, ... ; 0 for demons and vehicles). */
  readonly family: number;
  /** 0 for a permanent pet; else how long a temporary summon lasts. */
  readonly durationMs: number;
  readonly reaction: PetReaction;
  readonly command: PetCommand;
  readonly reactState: number;
  readonly commandState: number;
  readonly actionBar: readonly PetActionBarButton[];
  /**
   * Every spell the bar offers: the `spells` list the packet carries, plus
   * the spell buttons on the bar it does not list — a possessed unit's (the
   * Eye of Acherus) and a vehicle's bars list none and put everything on
   * the buttons. `passive` is the list's word; a button is castable.
   */
  readonly spells: readonly PetSpellEntry[];
  /** The pet's spells that cannot be cast yet, as `state.cooldowns()` gives the character's own; its global cooldown is not among them. */
  readonly cooldowns: readonly SpellCooldown[];
  readonly seq: number;
  readonly ts: number;
}


// ---------------------------------------------------------------- group

/** A party member's power, as the party frame's bar names it (`Powers`: 0 mana, 1 rage, 2 focus, 3 energy, 6 runic power). */
export type PartyPowerType = "mana" | "rage" | "focus" | "energy" | "happiness" | "runes" | "runic power";

/** One of a party member's visible auras, as its party frame shows it. */
export interface PartyMemberAura {
  readonly slot: number;
  readonly spellId: number;
  /** The client's Spell.dbc name for the id, when the module served one. */
  readonly name: string | undefined;
  /** The `AFLAG_*` byte; 0x80 is a debuff. A delta writes 1 for every aura of a member's own. */
  readonly flags: number;
}

/**
 * The party frame of a member out of sight, folded from
 * `SMSG_PARTY_MEMBER_STATS` (the server's delta) and `_FULL` (its answer to
 * `CMSG_REQUEST_PARTY_MEMBER_STATS`). The server sends these only while the
 * member is out of this character's sight range or on another map, and a
 * delta carries only what changed, so each field is the last value a packet
 * carried; one carried before a time in sight can be stale (while in sight
 * nothing is sent, and the member's unit in `units()` has the current
 * values, as a client's frame reads them there). Every field is `undefined`
 * until a packet carried it.
 *
 * `status` arrives only with the full updates the server sends on a group
 * join, a zone change, a teleport or map transfer and a resurrection, so a
 * death in place shows as `health` 0: `dead` is true on either. A ghost's
 * health is 1. The packet names no map: `position` is the member's x, y in
 * whole yards on whatever map it is on.
 */
export interface PartyMemberStats {
  /** `MEMBER_STATUS_ONLINE`, from the last packet that carried a status. */
  readonly online: boolean | undefined;
  /** `MEMBER_STATUS_DEAD`, or `health` observed as 0 (and not a ghost). */
  readonly dead: boolean | undefined;
  /** `MEMBER_STATUS_GHOST`: released, a spirit. */
  readonly ghost: boolean | undefined;
  readonly afk: boolean | undefined;
  readonly dnd: boolean | undefined;
  /** The raw `MEMBER_STATUS_*` bits behind the five above. */
  readonly statusFlags: number | undefined;
  readonly health: number | undefined;
  readonly maxHealth: number | undefined;
  readonly powerType: PartyPowerType | undefined;
  readonly power: number | undefined;
  readonly maxPower: number | undefined;
  readonly level: number | undefined;
  /** The zone the member is in, named from the client's AreaTable.dbc. */
  readonly zone: { readonly id: number; readonly name: string | undefined } | undefined;
  /** Whole yards, on the member's own map, which the packet does not name. */
  readonly position: { readonly x: number; readonly y: number } | undefined;
  /** The visible auras, by slot. */
  readonly auras: readonly PartyMemberAura[] | undefined;
  /** The cache's wall-clock stamp of the last packet for this member. */
  readonly asOf: number;
  readonly seq: number;
}

/** One other member of the party, as `SMSG_GROUP_LIST` lists them (self is never in the list). */
export interface GroupMember {
  readonly guid: GuidKey;
  readonly name: string;
  readonly online: boolean;
  readonly subGroup: number;
  readonly assistant: boolean;
  readonly leader: boolean;
  /** Whether the member's unit is in view (`units()` has it, with the current health and position). */
  readonly inView: boolean;
  /** The party frame while out of sight (`SMSG_PARTY_MEMBER_STATS`); `undefined` until one arrived. */
  readonly stats: PartyMemberStats | undefined;
}

/**
 * The party: the last `SMSG_GROUP_LIST` plus the invitation and
 * verdict packets around it. `inGroup` false with a `pendingInvite` is the
 * "X invites you to a group" dialog; `lastResult` is the server's word on the
 * last invite / uninvite / leave (`partyResultText` names it).
 * `undefined` until any group packet has been observed.
 */
export interface GroupState {
  readonly inGroup: boolean;
  readonly raid: boolean;
  /**
   * This character's own subgroup, 0-7, as `SMSG_GROUP_LIST` states it (a
   * member's is on the member): in a raid, the members sharing it are its
   * party. `undefined` out of a group.
   */
  readonly subGroup: number | undefined;
  readonly groupGuid: GuidKey | undefined;
  readonly leaderGuid: GuidKey | undefined;
  readonly leaderName: string | undefined;
  /** True when the leader guid is our own. */
  readonly leader: boolean;
  readonly members: readonly GroupMember[];
  readonly lootMethod: number | undefined;
  readonly pendingInvite: { readonly inviterName: string; readonly seq: number; readonly ts: number } | undefined;
  readonly lastResult:
    | { readonly operation: number; readonly name: string; readonly result: number; readonly text: string; readonly seq: number; readonly ts: number }
    | undefined;
  /** The last member who declined an invitation from us, by name. */
  readonly lastDecline: { readonly name: string; readonly seq: number; readonly ts: number } | undefined;
  readonly seq: number;
  readonly ts: number;
}


// ----------------------------------------------------------------- mail

/** One attached item of a mail, with the template name joined when the item query has answered. */
export interface MailItem {
  readonly index: number;
  /** What `takeMailItem(mailId, itemGuidLow)` sends. */
  readonly itemGuidLow: number;
  readonly itemId: number;
  readonly name: string | undefined;
  readonly count: number;
}

/** One mail of the inbox as the mailbox listed it. */
export interface MailEntry {
  readonly mailId: number;
  /** 0 a player, 2 the auction house, 3 a creature, 4 a gameobject, 5 the calendar. */
  readonly type: number;
  readonly senderGuid: GuidKey | undefined;
  /** The sender's name, when a name query has answered for the guid. */
  readonly senderName: string | undefined;
  readonly senderId: number | undefined;
  readonly subject: string;
  readonly body: string;
  readonly money: number;
  readonly cod: number;
  readonly read: boolean;
  readonly daysLeft: number;
  readonly items: readonly MailItem[];
  /** On a mail from the auction house: the sale it is about. `subject` and `body` are its wording. */
  readonly auction?: AuctionMail;
}

/** What an auction house mail is about: `auctionMailOf` reads it off the codes the server sends as subject and body. */
export interface AuctionMail {
  readonly kind: "outbid" | "won" | "sold" | "expired" | "bidder_refund" | "cancelled" | "sale_pending";
  readonly auctionId: number;
  readonly itemId: number;
  readonly count: number;
  /** Copper: the winning or returned bid (0 when nothing was bid), the buyout asked, the deposit, the house's cut. */
  readonly bid: number;
  readonly buyout: number;
  readonly deposit: number;
  readonly cut: number;
  /** On a pending sale: how long after the sale its money is delivered, in ms. */
  readonly moneyDelayMs?: number;
}

const AUCTION_MAIL_KINDS = ["outbid", "won", "sold", "expired", "bidder_refund", "cancelled", "sale_pending"] as const;
/** `MAIL_AUCTION`. */
const MAIL_TYPE_AUCTION = 2;

/**
 * An auction house mail's codes, as a client reads them: subject
 * `item:0:answer:auction:count`, body `guid:bid:buyout:deposit:cut:delay:eta`
 * (the guid the other player's, in hex; it is not served). `undefined` for
 * any other mail.
 */
export function auctionMailOf(mail: { readonly type: number; readonly subject: string; readonly body: string }): AuctionMail | undefined {
  if (mail.type !== MAIL_TYPE_AUCTION) return undefined;
  const subject = mail.subject.split(":").map(Number);
  const body = mail.body.split(":").slice(1).map(Number);
  const [itemId, , answer, auctionId, count] = subject;
  const [bid, buyout, deposit, cut, delay] = body;
  const kind = AUCTION_MAIL_KINDS[answer ?? -1];
  if (kind === undefined || [itemId, auctionId, count, bid, buyout, deposit, cut, delay].some((n) => n === undefined || !Number.isFinite(n))) return undefined;
  return {
    kind,
    auctionId: auctionId!,
    itemId: itemId!,
    count: count!,
    bid: bid!,
    buyout: buyout!,
    deposit: deposit!,
    cut: cut!,
    ...(kind === "sale_pending" ? { moneyDelayMs: delay! * 1000 } : {}),
  };
}

/** The subject and body an auction house mail reads as, in place of its codes. */
export function auctionMailText(a: AuctionMail, itemName: string | undefined): { subject: string; body: string } {
  const item = `${itemName ?? `item ${a.itemId}`}${a.count > 1 ? ` x${a.count}` : ""}`;
  switch (a.kind) {
    case "outbid":
      return { subject: `Outbid on ${item}`, body: `Someone outbid you. Your bid of ${a.bid} copper is returned in this mail.` };
    case "won":
      return { subject: `Auction won: ${item}`, body: `You paid ${a.bid} copper. The item is in this mail.` };
    case "sold":
      return { subject: `Auction successful: ${item}`, body: `Sold for ${a.bid} copper. This mail holds that plus the deposit of ${a.deposit} less the house's cut of ${a.cut}.` };
    case "expired":
      return { subject: `Auction expired: ${item}`, body: "Nobody bought it. The item is in this mail; the deposit is not returned." };
    case "bidder_refund":
      return { subject: `Auction cancelled: ${item}`, body: `The seller cancelled it. Your bid of ${a.bid} copper is returned in this mail.` };
    case "cancelled":
      return { subject: `Auction cancelled: ${item}`, body: "You cancelled it. The item is in this mail; the deposit is not returned." };
    case "sale_pending":
      return {
        subject: `Sale pending: ${item}`,
        body: `Sold for ${a.bid} copper. This mail holds no money: ${a.bid + a.deposit - a.cut} copper (the price plus the deposit of ${a.deposit} less the house's cut of ${a.cut}) comes in a second mail ${Math.round((a.moneyDelayMs ?? 0) / 60_000)} minutes after the sale.`,
      };
  }
}

/**
 * The mailbox: the frame last opened (`openMailbox`, or an
 * `SMSG_SHOW_MAILBOX` when the core does send one), the
 * inbox as last listed (`SMSG_MAIL_LIST_RESULT`), whether new mail has
 * arrived since (`SMSG_RECEIVED_MAIL`), and the last verdict
 * (`SMSG_SEND_MAIL_RESULT`; `mailResultText` names it). `undefined` until any
 * mail packet has been observed.
 */
export interface MailboxState {
  /** The mailbox object the frame was last opened on. */
  readonly guid: GuidKey | undefined;
  readonly mails: readonly MailEntry[];
  /** How many mails the server holds, including any the list could not fit. */
  readonly total: number;
  /** True after `SMSG_RECEIVED_MAIL` until the next list. */
  readonly newMail: boolean;
  readonly lastResult:
    | { readonly mailId: number; readonly action: number; readonly result: number; readonly text: string; readonly inventoryResult: number | undefined; readonly seq: number; readonly ts: number }
    | undefined;
  readonly seq: number;
  readonly ts: number;
}


// --------------------------------------------------------------- auction

/**
 * One auction as a search or an own list shows it. Prices are copper for the
 * whole stack. `minBid` is the least the next bid may be: the starting price,
 * or the current bid plus the house's raise.
 */
export interface AuctionRow {
  readonly auctionId: number;
  readonly itemId: number;
  /** The item's name with its random suffix ("of the Bear"), once the item query has answered. */
  readonly name: string | undefined;
  readonly count: number;
  readonly quality: number | undefined;
  readonly requiredLevel: number | undefined;
  /** The current bid; undefined when nobody has bid. */
  readonly bid: number | undefined;
  readonly minBid: number;
  /** Undefined when the seller set none. */
  readonly buyout: number | undefined;
  readonly minutesLeft: number;
  readonly sellerGuid: GuidKey;
  readonly sellerName: string | undefined;
  /** Your own auction. */
  readonly mine: boolean;
  /** The current bid is yours. */
  readonly winning: boolean;
  /** The enchantments on this copy, when it has any. */
  readonly enchants?: readonly string[];
}

/** What the house told this character while online: `outbid` and `won` as a bidder, `sold` and `expired` as a seller. `bid` is the new bid or the sale price. */
export interface AuctionNotice {
  readonly kind: "outbid" | "won" | "sold" | "expired";
  readonly auctionId: number;
  readonly itemId: number;
  readonly name: string | undefined;
  readonly bid: number | undefined;
  readonly seq: number;
  readonly ts: number;
}

/**
 * The auction house: the auctioneer it was last opened at, which house that
 * is, and the notices received (newest last, the last 20). `undefined` until
 * any auction packet. Listed rows are not held here: the calls return them.
 */
export interface AuctionHouseState {
  readonly guid: GuidKey | undefined;
  /** Whose house: auctioneers of one house list the same auctions. */
  readonly house: "alliance" | "horde" | "neutral" | undefined;
  readonly depositPercent: number | undefined;
  readonly cutPercent: number | undefined;
  readonly notices: readonly AuctionNotice[];
  readonly seq: number;
  readonly ts: number;
}

/** `AuctionHouseId`. */
export function auctionHouseName(houseId: number): "alliance" | "horde" | "neutral" | undefined {
  return houseId === 2 ? "alliance" : houseId === 6 ? "horde" : houseId === 7 ? "neutral" : undefined;
}

const AUCTION_ERROR_TEXT: Readonly<Record<number, string>> = {
  0: "ok",
  1: "inventory problem",
  2: "internal auction error",
  3: "not enough money",
  4: "the item or auction was not found",
  5: "there is already a higher bid",
  7: "the bid is under the minimum raise",
  10: "you cannot bid on your own auction, nor on one of another character of your account",
  13: "this account may not use the auction house",
};

/** The client's text for a `SMSG_AUCTION_COMMAND_RESULT` error code. */
export function auctionErrorText(error: number): string {
  return AUCTION_ERROR_TEXT[error] ?? `auction error ${error}`;
}

/**
 * The deposit a client's sell tab shows for a stack: the vendor price of the
 * stack at three times the house's percentage per 12 hours, at least 1 silver.
 */
export function auctionDeposit(sellPrice: number, count: number, hours: number, depositPercent: number): number {
  return Math.max(100, Math.floor((sellPrice * count * depositPercent * 3 * (hours / 12)) / 100));
}

// ----------------------------------------------------------------- arena

/** A side of an arena match. It says nothing about faction: both may be of yours. */
export type ArenaSide = "gold" | "green";

/** One player on a finished match's scoreboard. A player who left before the end is not on it. */
export interface ArenaScore {
  readonly guid: GuidKey;
  readonly name: string | undefined;
  readonly side: ArenaSide;
  readonly you: boolean;
  readonly killingBlows: number;
  readonly damage: number;
  readonly healing: number;
}

/** How the last match ended. */
export interface ArenaResult {
  /** Undefined when neither side won. */
  readonly winner: ArenaSide | undefined;
  readonly won: boolean;
  readonly scoreboard: readonly ArenaScore[];
  readonly seq: number;
  readonly ts: number;
}

/**
 * The arena queue and match, from the status packets the server sends on each
 * change. Seconds are worked out as you read them. A field that does not
 * belong to the `phase` is undefined.
 */
export interface ArenaState {
  /** `none` in neither queue nor match; `preparing` in the match with the gates still shut; `ended` still inside, the match over. */
  readonly phase: "none" | "waiting" | "invited" | "preparing" | "in_progress" | "ended";
  /** Players a side: 2, 3 or 5. */
  readonly size: number | undefined;
  readonly rated: boolean | undefined;
  readonly map: { readonly id: number; readonly name: string | undefined } | undefined;
  /** `waiting`: how long so far, and the average the server gives. */
  readonly waitedSeconds: number | undefined;
  readonly averageWaitSeconds: number | undefined;
  /** `invited`: until the invitation lapses. */
  readonly inviteSecondsLeft: number | undefined;
  /** Your side, from entering on. */
  readonly side: ArenaSide | undefined;
  /** `preparing`: until the gates open. */
  readonly startsInSeconds: number | undefined;
  /** `in_progress`: since the gates opened. */
  readonly elapsedSeconds: number | undefined;
  /** `ended`: until everyone is sent back. */
  readonly closesInSeconds: number | undefined;
  /** The last match that ended while you were in it, kept after you leave. */
  readonly result: ArenaResult | undefined;
  readonly seq: number;
  readonly ts: number;
}

/** `BG_START_DELAY_1M`: how long an arena's gates stay shut. */
export const ARENA_PREPARATION_MS = 60_000;

/** `arenaFaction`: 1 gold, 0 green. */
export function arenaSide(arenaFaction: number): ArenaSide {
  return arenaFaction === 1 ? "gold" : "green";
}

const ARENA_JOIN_TEXT: Readonly<Record<number, string>> = {
  [-3]: "the group is not the size of the arena asked for",
  [-5]: "you are already in a queue; leaveArena() leaves it",
  [-8]: "you are in a battleground",
  [-10]: "the group's levels are not all in one arena level range",
  [-11]: "a group member could not join",
  [-12]: "a group member is offline, already queued or in a match",
  [-13]: "you or a group member are using the dungeon finder",
};

/** What a refused join means (`GroupJoinBattlegroundResult`). */
export function arenaJoinText(result: number): string {
  return ARENA_JOIN_TEXT[result] ?? `the queue did not take you (result ${result})`;
}

// ----------------------------------------------------------------- bank

/**
 * The bank: the banker the frame was last opened at
 * (`SMSG_SHOW_BANK`) and the bank slots, addressed the way the bank opcodes
 * want them — `bag` 255 with `slot` 39-66 for the main bank, a bank bag's own
 * slot (67-73) with `slot` 0..numSlots-1 for its contents. The slots come
 * from the self update fields (a client has them from login), so `items` is
 * populated whether or not a bank frame is open; depositing and withdrawing
 * need the frame.
 */
export interface BankContents {
  readonly guid: GuidKey | undefined;
  readonly items: readonly BagSlotItem[];
  readonly bags: readonly WornBag[];
  /** Empty slots across the main bank slots the character has bought and every bank bag of known size. */
  readonly freeSlots: number;
  readonly totalSlots: number;
}


// ---------------------------------------------------------------- trade

/**
 * The trade window: the last `SMSG_TRADE_STATUS` (`tradeStatusText` names
 * it), who the window is with, and both sides. `theirs` is the other
 * trader's side as `SMSG_TRADE_STATUS_EXTENDED` shows it; `mine` is what this
 * character placed through its own raw `CMSG_SET_TRADE_ITEM` /
 * `CMSG_CLEAR_TRADE_ITEM` / `CMSG_SET_TRADE_GOLD`, which the core never
 * echoes back. `traderGuid` is the begin's proposer, or the player this
 * character's own `CMSG_INITIATE_TRADE` named: the core answers a successful
 * initiate with nothing. `open` is true from the window opening (status 2,
 * both sides empty) until a cancel, a completion or another close, which
 * empties both sides and keeps the trader named. A refusal with no window
 * (0 busy: that player is already in a trade, pending or open, or is you)
 * names the player asked. `undefined` until any trade packet.
 */
export interface TradeState {
  readonly status: number;
  readonly statusText: string;
  readonly open: boolean;
  readonly traderGuid: GuidKey | undefined;
  readonly mine: TradeSide | undefined;
  readonly theirs: TradeSide | undefined;
  readonly seq: number;
  readonly ts: number;
}

export interface TradeSide {
  readonly money: number;
  readonly items: readonly { readonly slot: number; readonly itemId: number; readonly name: string | undefined; readonly count: number }[];
  readonly seq: number;
}


// ---------------------------- pets, group, mail, trade result text

const PARTY_RESULT_TEXT: Readonly<Record<number, string>> = {
  0: "ok",
  1: "cannot find that player",
  2: "that player is not in your party",
  3: "that player is not in your instance",
  4: "your party is full",
  5: "that player is already in a group",
  6: "you are not in a group",
  7: "you are not the party leader",
  8: "that player is of the wrong faction",
  9: "that player is ignoring you",
  12: "that player is in the dungeon finder queue",
  13: "invites are restricted",
  14: "cannot invite while in combat",
  15: "unknown realm",
  16: "party server unavailable",
  17: "the party is busy",
  18: "ambiguous player name",
  25: "a member is below the level a raid group requires",
};

const MAIL_RESULT_TEXT: Readonly<Record<number, string>> = {
  0: "ok",
  1: "inventory problem (see inventoryResult)",
  2: "cannot send mail to yourself",
  3: "not enough money",
  4: "recipient not found",
  5: "recipient is not on your faction",
  6: "internal mail error",
  14: "mail is disabled for trial accounts",
  15: "the recipient's mailbox is full",
  16: "cannot send a wrapped item with COD",
  17: "mail and chat are suspended",
  18: "too many attachments",
  19: "an attachment is invalid",
  21: "the item has expired",
};

const TRADE_STATUS_TEXT: Readonly<Record<number, string>> = {
  0: "busy: that player is already in a trade",
  1: "begin trade",
  2: "window open",
  3: "trade canceled",
  4: "the other side accepted",
  5: "busy",
  6: "no target",
  7: "back to trade: an accept was cleared",
  8: "trade complete",
  9: "trade rejected",
  10: "target too far away",
  11: "wrong faction",
  12: "window closed",
  14: "target is ignoring you",
  15: "you are stunned",
  16: "target is stunned",
  17: "you are dead",
  18: "target is dead",
  19: "you are logging out",
  20: "target is logging out",
  21: "trial account",
  22: "wrong realm",
  23: "not on the tap list",
};

const PET_TAME_FAILURE_TEXT: Readonly<Record<number, string>> = {
  1: "invalid creature",
  2: "you already have too many pets",
  3: "that creature is already owned",
  4: "that creature cannot be tamed",
  5: "another summon is active",
  6: "units cannot tame",
  7: "no pet available",
  8: "internal error",
  9: "the creature's level is too high",
  10: "the creature is dead",
  11: "the creature is not dead",
  12: "you cannot control exotic pets",
  13: "unknown error",
};

const PET_FEEDBACK_TEXT: Readonly<Record<number, string>> = {
  0: "none",
  1: "your pet is dead",
  2: "there is nothing to attack",
  3: "your pet cannot attack that target",
};

// ----------------------------------------------------- group loot rolls

/** A vote on a group loot roll, as the roll frame's buttons name them. */
export type RollChoice = "need" | "greed" | "pass" | "disenchant";

/** The wire `RollVote` for each button (`CMSG_LOOT_ROLL`, `SMSG_LOOT_ROLL.rollType`). */
export const ROLL_VOTE: Readonly<Record<RollChoice, number>> = { pass: 0, need: 1, greed: 2, disenchant: 3 };

/**
 * One open roll frame: an over-threshold item on a group-looted
 * corpse the server asked this character to vote on (`SMSG_LOOT_START_ROLL`).
 * `rollGuid` is what the vote names; `deadline` is when the frame closes
 * (arrival plus the countdown, on the local clock); `allowed` lists the
 * buttons the server offered — pass is always among them.
 */
export interface PendingRoll {
  readonly rollGuid: GuidKey;
  readonly slot: number;
  readonly itemId: number;
  /** From the item query, when answered. */
  readonly name: string | undefined;
  readonly quality: number | undefined;
  readonly count: number;
  readonly allowed: readonly RollChoice[];
  readonly deadline: number;
  readonly seq: number;
  readonly ts: number;
}


// ------------------------------------------------------------ item text

/**
 * The text of a carried item the character has read: a book's or
 * letter's pages (`SMSG_PAGE_TEXT_QUERY_RESPONSE`, in chain order) or the
 * player-written text on a mailed letter (`SMSG_ITEM_TEXT_QUERY_RESPONSE`).
 */
export interface ItemText {
  readonly guid: GuidKey;
  readonly itemId: number | undefined;
  readonly name: string | undefined;
  readonly pages: readonly string[];
  /** Whether every page of the chain has arrived. */
  readonly complete: boolean;
}


// ---------------------------- pets, group, mail, trade result text

/**
 * The client's text for a `SMSG_PARTY_COMMAND_RESULT` code; the code itself
 * when the SDK does not name it. Code 14 means one thing on a raid's subgroup
 * swap (operation 4) and another on everything else, as the client reads it.
 */
export function partyResultText(result: number, operation?: number): string {
  if (operation === 4 && result === 14) return "the subgroup swap failed";
  return PARTY_RESULT_TEXT[result] ?? `party result ${result}`;
}
/** The client's text for a `SMSG_SEND_MAIL_RESULT` result code. */
export function mailResultText(result: number): string {
  return MAIL_RESULT_TEXT[result] ?? `mail result ${result}`;
}
/** The client's text for a `SMSG_TRADE_STATUS` code. */
export function tradeStatusText(status: number): string {
  return TRADE_STATUS_TEXT[status] ?? `trade status ${status}`;
}
/** The client's text for a `SMSG_PET_TAME_FAILURE` code. */
export function petTameFailureText(result: number): string {
  return PET_TAME_FAILURE_TEXT[result] ?? `tame failure ${result}`;
}
/** The client's text for a `SMSG_PET_ACTION_FEEDBACK` code. */
export function petFeedbackText(feedback: number): string {
  return PET_FEEDBACK_TEXT[feedback] ?? `pet feedback ${feedback}`;
}


/**
 * The cooldown timers a client runs for itself (`cooldowns.ts`), from the
 * packets it runs them on, and the order of the spellbook. Frames are
 * hand-written from module/PROTOCOL.md; names, ids and times are invented.
 */
import { describe, expect, test } from "bun:test";

import { parseEventFrame, type ClientCooldown, type ItemSpell } from "../src/protocol";
import { StateCache } from "../src/state";
import { inventorySlot, ITEM_ENTRY, ITEM_GUID, itemCreate, loginSequence } from "./fixtures";

const ME = "7";
const PET = "99";
const T = 1_700_000_100_000;
const MAGE = 8;
const FAMILY = 3;

type Frame = { opcode: string; data: unknown; ts: number };
const at = (ms: number, opcode: string, data: unknown): Frame => ({ opcode, data, ts: T + ms });
const start = (ms: number, spellId: number, extra: object = {}) => at(ms, "SMSG_SPELL_START", { casterGuid: ME, spellId, castTimeMs: 0, ...extra });
const go = (ms: number, spellId: number, extra: object = {}) => at(ms, "SMSG_SPELL_GO", { casterGuid: ME, spellId, hitGuids: [], misses: [], ...extra });
const cast = (ms: number, spellId: number, extra: object = {}) => [start(ms, spellId, extra), go(ms, spellId, extra)];
const mod = (kind: "FLAT" | "PCT", op: number, bit: number, total: number) => at(0, `SMSG_SET_${kind}_SPELL_MODIFIER`, { bit, op, total });
const fields = (f: Record<string, number>) => at(0, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: ME, fields: f }] });

const GCD = { startRecoveryMs: 1500, startRecoveryCategory: 133 } as const;
/** Family bit n of the test class. */
const flags = (...bits: number[]) => [0, 1, 2].map((w) => bits.filter((b) => b >> 5 === w).reduce((m, b) => (m | (1 << (b & 31))) >>> 0, 0));
const book: { spellId: number; rank?: number; name: string; clientCooldown?: ClientCooldown }[] = [
  { spellId: 10, name: "Ember", clientCooldown: { ...GCD, family: FAMILY, familyFlags: flags(4), dmgClass: 1 } },
  { spellId: 11, name: "Freeze Ring", clientCooldown: { ...GCD, recoveryMs: 25_000, family: FAMILY, familyFlags: flags(6, 40), dmgClass: 1 } },
  { spellId: 12, name: "Hot Ward", clientCooldown: { ...GCD, category: 56, categoryRecoveryMs: 30_000, family: FAMILY, familyFlags: flags(3) } },
  { spellId: 13, name: "Cold Ward", clientCooldown: { ...GCD, category: 56, categoryRecoveryMs: 30_000, family: FAMILY, familyFlags: flags(8) } },
  { spellId: 14, name: "Stranger's Ward", clientCooldown: { category: 56, categoryRecoveryMs: 30_000, family: 0 } },
  { spellId: 15, name: "Hush", clientCooldown: { recoveryMs: 24_000, family: FAMILY, familyFlags: flags(14) } },
  { spellId: 16, name: "Poise", clientCooldown: { recoveryMs: 120_000, family: FAMILY, familyFlags: flags(20), attributes: 0x02000000 } },
  { spellId: 17, name: "Swift Kick", clientCooldown: { startRecoveryMs: 1000, startRecoveryCategory: 133, family: FAMILY, familyFlags: flags(22), dmgClass: 2 } },
  { spellId: 18, name: "Long Rest", clientCooldown: { startRecoveryMs: 500, startRecoveryCategory: 7, family: FAMILY } },
  { spellId: 19, name: "Inner Calm", clientCooldown: { ...GCD, attributes: 0x40 } },
  { spellId: 20, name: "Unknown Craft" },
];

function world(...frames: (Frame | Frame[])[]): StateCache {
  const all = [
    ...loginSequence,
    ...[fields({ class: MAGE, castSpeed: 1 }), at(0, "SMSG_INITIAL_SPELLS", { spells: book, cooldowns: [] }), ...frames.flat()].map((f, i) => ({ seq: 1000 + i, opcodeId: 0x100, ...f })),
  ];
  const events = all.map((f) => {
    const parsed = parseEventFrame(JSON.stringify(f));
    if (!parsed.ok) throw new Error(`fixture did not parse: ${parsed.error}`);
    return parsed.event;
  });
  return StateCache.replay(events, { seed: { guid: ME } });
}
/** What runs at `ms`, the global cooldown apart: spell id -> ms left. */
const left = (c: StateCache, ms: number) => Object.fromEntries(c.cooldowns(T + ms).filter((r) => r.gcd !== true).map((r) => [r.spellId, r.readyAt === undefined ? undefined : r.readyAt - T - ms]));
const gcd = (c: StateCache, ms: number) => c.cooldowns(T + ms).filter((r) => r.gcd === true).map((r) => [r.spellId, r.readyAt! - T - ms]);

describe("the global cooldown", () => {
  test("runs from our own SMSG_SPELL_START, on every spell of its category and no other", () => {
    const c = world(start(0, 10, { castTimeMs: 2500 }));
    expect(gcd(c, 100)).toEqual([10, 11, 12, 13, 17].map((id) => [id, 1400]));
    expect(gcd(c, 1500)).toEqual([]);
    expect(c.cooldowns(T + 100)[0]).toMatchObject({ spellId: 10, gcd: true, cooldownMs: 1500 });
  });

  test("haste shortens a caster's, to a second at the least; a melee ability's not at all", () => {
    expect(gcd(world(fields({ castSpeed: 0.8 }), start(0, 10)), 0)[0]).toEqual([10, 1200]);
    expect(gcd(world(fields({ castSpeed: 0.5 }), start(0, 10)), 0)[0]).toEqual([10, 1000]);
    expect(gcd(world(fields({ castSpeed: 0.8 }), start(0, 17)), 0)[0]).toEqual([10, 1000]);
  });

  test("a modifier reaches one of 1 to 1.5s; a shorter one is left as it is", () => {
    expect(gcd(world(mod("FLAT", 21, 4, -300), start(0, 10)), 0)[0]).toEqual([10, 1200]);
    expect(gcd(world(mod("FLAT", 21, 4, -300), start(0, 18)), 0)).toEqual([[18, 500]]);
  });

  test("an interrupted cast gives it back; one that failed at its end, or was refused, does not", () => {
    const failure = (result: number) => at(400, "SMSG_SPELL_FAILURE", { casterGuid: ME, spellId: 10, result });
    const casting = start(0, 10, { castTimeMs: 2500 });
    expect(gcd(world(casting, failure(40)), 500)).toEqual([]);
    expect(gcd(world(casting, failure(12)), 500)).toHaveLength(5);
    // Interrupted once it is out: a channel, whose global cooldown stands.
    expect(gcd(world(casting, go(10, 10), failure(40)), 500)).toHaveLength(5);
    expect(world(at(0, "SMSG_CAST_FAILED", { spellId: 10, result: 67 })).cooldowns(T + 1)).toEqual([]);
  });

  test("a triggered cast and someone else's start none", () => {
    expect(world(cast(0, 11, { triggered: true })).cooldowns(T + 1)).toEqual([]);
    expect(world(cast(0, 11, { casterGuid: "555" })).cooldowns(T + 1)).toEqual([]);
  });

  test("a weapon swap's is a 0ms row with the marker spell's own columns", () => {
    const c = world(at(0, "SMSG_SPELL_COOLDOWN", { guid: ME, flags: 1, cooldowns: [{ spellId: 9999, cooldownMs: 0, clientCooldown: GCD }] }));
    expect(gcd(c, 500)[0]).toEqual([10, 1000]);
  });

  test("a spell with longer to go is listed once, with its own time, before those only the global one holds", () => {
    expect(world(cast(0, 11)).cooldowns(T + 1000).map((r) => [r.spellId, r.gcd])).toEqual([[11, undefined], [10, true], [12, true], [13, true], [17, true]]);
    // The other way round: its own has a second left, the global one more.
    expect(world(cast(0, 11), start(24_000, 10)).cooldowns(T + 24_100).find((r) => r.spellId === 11)).toMatchObject({ gcd: true, readyAt: T + 25_500 });
  });
});

describe("a spell's own cooldown", () => {
  test("runs from our own SMSG_SPELL_GO", () => {
    const c = world(start(0, 11, { castTimeMs: 1000 }), go(1000, 11));
    expect(left(c, 1000)).toEqual({ 11: 25_000 });
    expect(c.cooldowns(T + 26_001)).toEqual([]);
  });

  test("under the class's modifiers: percent of the base, then flat; one total a family bit", () => {
    const mods = [mod("PCT", 11, 6, -20), mod("FLAT", 11, 6, -2000)];
    expect(left(world(mods, cast(0, 11)), 0)).toEqual({ 11: 18_000 });
    // Another bit's modifier, and another family's spell with the same bit.
    expect(left(world(mod("FLAT", 11, 9, -2000), cast(0, 11)), 0)).toEqual({ 11: 25_000 });
    // A later total replaces the earlier one.
    expect(left(world(mods, mod("PCT", 11, 6, 0), cast(0, 11)), 0)).toEqual({ 11: 23_000 });
    // A cooldown modified to nothing.
    expect(left(world(mod("FLAT", 11, 14, -60_000), cast(0, 15)), 0)).toEqual({});
  });

  test("a replay forgets the modifiers it is about to restate", () => {
    const c = world(mod("FLAT", 11, 6, -5000), at(1, "WB_SESSION_STATE", { character: "Fixture", guid: ME, inWorld: true, map: 0, x: 0, y: 0, z: 0, o: 0, level: 80, replay: true }), at(2, "SMSG_INITIAL_SPELLS", { spells: book, cooldowns: [] }), cast(10, 11));
    expect(left(c, 10)).toEqual({ 11: 25_000 });
  });

  test("a shared category holds the book's other spells of the family", () => {
    expect(left(world(cast(0, 12)), 0)).toEqual({ 12: 30_000, 13: 30_000 });
    expect(left(world(cast(0, 14)), 0)).toEqual({ 14: 30_000 });
  });

  test("a time the server gave for the same cast stands over the columns'", () => {
    const c = world(start(0, 11), at(0, "SMSG_SPELL_COOLDOWN", { guid: ME, flags: 0, cooldowns: [{ spellId: 11, cooldownMs: 40_000 }] }), go(0, 11));
    expect(left(c, 0)).toEqual({ 11: 40_000 });
    // And only for that cast.
    expect(left(world(at(0, "SMSG_SPELL_COOLDOWN", { guid: ME, flags: 0, cooldowns: [{ spellId: 11, cooldownMs: 40_000 }] }), cast(50_000, 11)), 50_000)).toEqual({ 11: 25_000 });
  });

  test("one that starts on an event is held without a time until the event, which comes twice", () => {
    const event = (ms: number) => at(ms, "SMSG_COOLDOWN_EVENT", { spellId: 16, guid: ME });
    const held = world(cast(0, 16));
    expect(held.cooldowns(T + 5000)).toMatchObject([{ spellId: 16, readyAt: Number.POSITIVE_INFINITY, cooldownMs: undefined }]);
    const c = world(cast(0, 16), event(8000), event(8100));
    expect(left(c, 8100)).toEqual({ 16: 119_900 });
  });

  test("the event behind a refused cast starts nothing", () => {
    const refused = [at(0, "SMSG_CAST_FAILED", { spellId: 16, result: 85 }), at(0, "SMSG_COOLDOWN_EVENT", { spellId: 16, guid: ME })];
    expect(world(refused).cooldowns(T + 1)).toEqual([]);
    expect(left(world(cast(0, 16), refused), 1)).toEqual({ 16: Number.POSITIVE_INFINITY });
  });

  test("the wait's own end counts though a refusal's event came just before it", () => {
    const event = (ms: number) => at(ms, "SMSG_COOLDOWN_EVENT", { spellId: 16, guid: ME });
    const c = world(cast(0, 16), at(8000, "SMSG_CAST_FAILED", { spellId: 16, result: 67 }), event(8000), event(8001), event(8001));
    expect(left(c, 8001)).toEqual({ 16: 120_000 });
  });

  test("cleared, and moved, where the server says so", () => {
    expect(left(world(cast(0, 11), at(1, "SMSG_CLEAR_COOLDOWN", { spellId: 11, guid: ME })), 2)).toEqual({});
    expect(left(world(cast(0, 11), at(1, "SMSG_MODIFY_COOLDOWN", { spellId: 11, guid: ME, deltaMs: -10_000 })), 1000)).toEqual({ 11: 14_000 });
  });

  test("a cleared rank frees the ranks its category held with it, and no other spell of the category", () => {
    const ranks = [21, 22].map((spellId, i) => ({ spellId, rank: i + 1, name: "Rime Ward", clientCooldown: { category: 56, categoryRecoveryMs: 30_000, family: FAMILY } }));
    const c = world(at(0, "SMSG_INITIAL_SPELLS", { spells: [...book, ...ranks], cooldowns: [] }), cast(0, 22), at(1, "SMSG_CLEAR_COOLDOWN", { spellId: 22, guid: ME }));
    expect(left(c, 0)).toEqual({ 12: 30_000, 13: 30_000 });
  });

  test("a login restates them, with the category's other spells the packet leaves out", () => {
    const c = world(cast(0, 11), at(5000, "SMSG_INITIAL_SPELLS", { spells: book, cooldowns: [{ spellId: 12, itemId: 0, category: 0, cooldownMs: 9000, categoryCooldownMs: 0 }] }));
    expect(left(c, 5000)).toEqual({ 12: 9000, 13: 9000 });
  });

  test("a spell with no columns served is what it was: no row for a cast, no time for an event", () => {
    expect(world(cast(0, 20)).cooldowns(T + 1)).toEqual([]);
    expect(world(at(0, "SMSG_COOLDOWN_EVENT", { spellId: 20, guid: ME })).cooldowns(T + 1)).toMatchObject([{ spellId: 20, readyAt: undefined }]);
  });
});

describe("a carried item's use", () => {
  const USE = 700;
  const use = (extra: Partial<ItemSpell>): ItemSpell => ({ spellId: USE, trigger: 0, charges: 0, cooldownMs: 120_000, category: 1141, categoryCooldownMs: 20_000, clientCooldown: { family: 0 }, ...extra });
  const template = (cls: number, subClass: number, spells: ItemSpell[]) => at(0, "SMSG_ITEM_QUERY_SINGLE_RESPONSE", { itemId: ITEM_ENTRY, found: true, name: "Fixture Charm", class: cls, subClass, spells });
  const carrying = [inventorySlot, itemCreate].map((f) => ({ ...(f as { opcode: string; data: unknown }), ts: T }));
  const from = { castItemGuid: ITEM_GUID };

  test("runs the item's own time, and names the item", () => {
    const c = world(carrying, template(4, 0, [use({}), use({ spellId: 701 })]), cast(0, USE, from));
    expect(c.cooldowns(T)).toMatchObject([{ spellId: USE, itemId: ITEM_ENTRY, cooldownMs: 120_000 }, { spellId: 701, itemId: ITEM_ENTRY, cooldownMs: 20_000 }]);
    // What the columns say of it stays out of the item a program reads.
    expect(c.items.get(ITEM_ENTRY)?.value.spells?.[0]).toEqual({ spellId: USE, trigger: 0, charges: 0, name: undefined });
  });

  test("a potion's waits for the end of the fight", () => {
    const drink = [carrying, template(0, 1, [use({ cooldownMs: undefined, category: 4, categoryCooldownMs: 60_000 })]), cast(0, USE, from)];
    expect(left(world(...drink), 30_000)).toEqual({ [USE]: Number.POSITIVE_INFINITY });
    const c = world(...drink, at(30_000, "SMSG_COOLDOWN_EVENT", { spellId: USE, guid: ME }));
    expect(c.cooldowns(T + 30_000)).toMatchObject([{ spellId: USE, itemId: ITEM_ENTRY, readyAt: T + 90_000 }]);
  });

  test("a category's hold reaches an item first seen while it runs, a login's included", () => {
    const late = template(0, 1, [use({ cooldownMs: undefined, category: 4, categoryCooldownMs: 60_000 }), use({ spellId: 702, cooldownMs: undefined, category: 4, categoryCooldownMs: 60_000 })]);
    const login = at(0, "SMSG_INITIAL_SPELLS", { spells: book, cooldowns: [{ spellId: USE, itemId: ITEM_ENTRY, category: 4, cooldownMs: 0, categoryCooldownMs: 40_000 }] });
    expect(left(world(carrying, login), 0)).toEqual({ [USE]: 40_000 });
    expect(left(world(carrying, login, late), 0)).toEqual({ [USE]: 40_000, 702: 40_000 });
    // The category's part of a longer cooldown has gone by.
    expect(left(world(carrying, template(4, 0, [use({}), use({ spellId: 701 })]), at(0, "SMSG_INITIAL_SPELLS", { spells: book, cooldowns: [{ spellId: USE, itemId: ITEM_ENTRY, category: 0, cooldownMs: 90_000, categoryCooldownMs: 0 }] })), 0)).toEqual({ [USE]: 90_000 });
  });

  test("just put on, it waits 30s", () => {
    expect(world(carrying, at(0, "SMSG_ITEM_COOLDOWN", { itemGuid: ITEM_GUID, spellId: USE })).cooldowns(T)).toMatchObject([{ spellId: USE, itemId: ITEM_ENTRY, readyAt: T + 30_000 }]);
  });
});

describe("the pet's cooldowns", () => {
  const BITE = 800;
  const bar = at(0, "SMSG_PET_SPELLS", {
    guid: PET, removed: false,
    actionBar: [{ slot: 3, type: 0x81, spellId: BITE, autocast: false, name: "Nip", clientCooldown: { recoveryMs: 10_000 } }],
    spells: [{ spellId: BITE, active: 0x81, autocast: false, name: "Nip", clientCooldown: { recoveryMs: 10_000 } }],
    cooldowns: [{ spellId: 801, category: 0, cooldownMs: 3000, categoryCooldownMs: 0 }],
  });
  const rows = (c: StateCache, ms: number) => c.pet(T + ms)?.cooldowns.map((r) => [r.spellId, r.readyAt! - T - ms]);

  test("run from its own casts, apart from ours, and end", () => {
    const c = world(bar, go(1000, BITE, { casterGuid: PET }));
    expect(rows(c, 1000)).toEqual([[BITE, 10_000], [801, 2000]]);
    expect(rows(c, 3500)).toEqual([[BITE, 7500]]);
    expect(c.cooldowns(T + 1000)).toEqual([]);
    expect(rows(world(bar, go(1000, BITE, { casterGuid: PET }), at(2000, "SMSG_CLEAR_COOLDOWN", { spellId: BITE, guid: PET })), 4000)).toEqual([]);
  });

  test("its buttons are shown without the columns", () => {
    expect(world(bar).pet(T)?.actionBar[0]).toEqual({ slot: 3, type: 0x81, spellId: BITE, autocast: false, name: "Nip" });
  });
});

describe("the spellbook's order", () => {
  const timed = { clientCooldown: GCD };
  const spells = [
    { spellId: 1, rank: 1, name: "Ember", ...timed },
    { spellId: 2, rank: 2, name: "Ember", ...timed },
    { spellId: 3, rank: 1, name: "Swords" },
    { spellId: 5, rank: 1, name: "Mend", ...timed },
    { spellId: 9, rank: 3, name: "Ember", ...timed },
    { spellId: 8, rank: 1, name: "Blink", ...timed },
    { spellId: 40, rank: 1, name: "Grit" },
    { spellId: 41, rank: 2, name: "Grit" },
    { spellId: 50, rank: 1 },
  ];
  const order = (rows: object[]) => world(at(1, "SMSG_INITIAL_SPELLS", { spells: rows, cooldowns: [] })).spells();

  test("the highest rank of each spell it can cast, then the rest, then the lower ranks from the top", () => {
    expect(order(spells).map((s) => s.spellId)).toEqual([5, 8, 9, 3, 41, 50, 2, 40, 1]);
    expect(order(spells).find((s) => s.name === "Ember")?.rank).toBe(3);
  });

  test("a row says nothing of the columns it was sorted by", () => {
    expect(Object.keys(order(spells)[0]!).sort()).toEqual(["name", "rank", "seq", "spellId", "ts"]);
  });

  test("without them, the highest ranks still come first", () => {
    expect(order(spells.map(({ spellId, rank, name }) => ({ spellId, rank, name }))).map((s) => s.spellId)).toEqual([3, 5, 8, 9, 41, 50, 2, 40, 1]);
  });
});

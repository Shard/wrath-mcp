/**
 * Professions: recipe rows, gathering nodes, the bite, loot windows a spell
 * or a bobber opened, and the words a refused craft or gather comes back in.
 * Frames are hand-written from module/PROTOCOL.md; names are invented.
 */
import { describe, expect, test } from "bun:test";

import { connect, type WrathClient } from "../src/client";
import { castFailed, CHEST_ENTRY, CHEST_GUID, chestCreate, chestLootResponse, CREATURE_GUID, frames, itemPushed, loginSequence, SELF_GUID, selfCreate } from "./fixtures";
import { startStub, type StubServer } from "./server";

const frame = (seq: number, opcode: string, data: unknown) => ({ seq, opcode, opcodeId: 0x100, ts: 1_700_000_000_000 + seq, data });
const MINING = 2575;
const SMELT = 9001;
const ORE = 9002;
const BAR = 9003;
const BOBBER = "17370384359885900497";

const nodeQuery = (value = 0) =>
  frame(13, "SMSG_GAMEOBJECT_QUERY_RESPONSE", { entry: CHEST_ENTRY, found: true, name: "Tin Seam", type: 3, displayId: 1, castBarCaption: "", lockSkills: [{ skillId: 186, name: "Mining", value }] });
const learned = (seq: number, spellId: number, extra: object) => frame(seq, "SMSG_LEARNED_SPELL", { spellId, rank: 1, ...extra });
const mining = learned(14, MINING, { name: "Mining", skillId: 186 });
const smelt = learned(15, SMELT, { name: "Smelt Tin", reagents: [{ itemId: ORE, count: 2 }], spellFocus: 3, creates: { itemId: BAR, count: 1 }, skillId: 186, yellowAt: 25, grayAt: 70 });
const oreQuery = frame(16, "SMSG_ITEM_QUERY_SINGLE_RESPONSE", { itemId: ORE, found: true, name: "Tin Ore", quality: 1 });
const skill = (value: number) => frame(17, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: { skill0Id: 186, skill0Value: value, skill0Max: 75 } }] });
const release = (seq: number, guid: string) => frame(seq, "SMSG_LOOT_RELEASE_RESPONSE", { guid });
const go = (seq: number, spellId: number) => frame(seq, "SMSG_SPELL_GO", { casterGuid: SELF_GUID, spellId, hitGuids: [], misses: [] });
const failedWith = (seq: number, spellId: number, result: number, named: object) => frame(seq, "SMSG_CAST_FAILED", { spellId, result, ...named });

async function world(extra: unknown[], onAction?: (stub: StubServer, action: string) => void): Promise<{ stub: StubServer; client: WrathClient }> {
  const all = [...loginSequence, selfCreate, ...extra] as { seq: number }[];
  let stub!: StubServer;
  stub = startStub({
    onConnect: () => frames(all),
    failAction: (action) => {
      queueMicrotask(() => onAction?.(stub, action));
      return undefined;
    },
  });
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  await client.createSession({ character: "Fenwick" });
  await client.events.waitFor((e) => e.seq === all[all.length - 1]!.seq, { timeout: 2000 });
  return { stub, client };
}
const push = (stub: StubServer, ...fs: unknown[]) => fs.forEach((f) => stub.push(JSON.stringify(f)));
const done = async (w: { stub: StubServer; client: WrathClient }) => {
  w.client.close();
  await w.stub.stop();
};

describe("what state shows", () => {
  test("a recipe reads with names, what is carried and where it is cast; other rows stay as they were", async () => {
    const w = await world([mining, smelt, oreQuery]);
    expect(w.client.state.spell(SMELT)?.recipe).toEqual({
      reagents: [{ itemId: ORE, name: "Tin Ore", count: 2, have: 0 }],
      near: "forge",
      creates: { itemId: BAR, name: undefined, count: 1 },
      skillId: 186,
      yellowAt: 25,
      grayAt: 70,
    });
    expect(w.client.state.spell(MINING)).not.toHaveProperty("recipe");
    await done(w);
  });

  test("a node names its skill, and a bobber says when a fish is on it", async () => {
    const bob = (seq: number, update: string, goState: number) =>
      frame(seq, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update, guid: BOBBER, objectType: "gameObject", pos: { x: 9, y: 0, z: 0, o: 0 }, fields: { entry: 35591, goType: 17, goState } }] });
    const w = await world([chestCreate, nodeQuery(65), bob(18, "create", 1)]);
    const units = () => w.client.state.units({ type: "gameObject" });
    expect(units().find((u) => u.guid === CHEST_GUID)?.requiresSkill).toEqual({ skillId: 186, name: "Mining", value: 65 });
    expect(units().find((u) => u.guid === BOBBER)?.hooked).toBe(false);
    push(w.stub, bob(19, "values", 0));
    await w.client.events.waitFor((e) => e.seq === 19, { timeout: 2000 });
    expect(units().find((u) => u.guid === BOBBER)?.hooked).toBe(true);
    expect(units().find((u) => u.guid === CHEST_GUID)).not.toHaveProperty("hooked");
    await done(w);
  });
});

describe("lootCorpse on a node", () => {
  test("casts the gathering spell and empties the window", async () => {
    const w = await world([chestCreate, nodeQuery(), mining], (stub, a) => {
      if (a === "cast_spell") push(stub, go(30, MINING), chestLootResponse(31));
      if (a === "loot_release") push(stub, itemPushed(32), release(33, CHEST_GUID));
    });
    expect(await w.client.lootCorpse(CHEST_GUID)).toMatchObject({ ok: true, status: "looted" });
    expect(w.stub.actions.filter((a) => a.action === "cast_spell")).toMatchObject([{ spellId: MINING, targetGuid: CHEST_GUID }]);
    await done(w);
  });

  test("a missing tool, too low a skill and an unlearned one each say so", async () => {
    let refusal: unknown;
    const w = await world([chestCreate, nodeQuery(65), mining, skill(10)], (stub, a) => {
      if (a === "cast_spell") push(stub, refusal);
    });
    refusal = failedWith(30, MINING, 130, { toolCategories: [165] });
    expect(await w.client.lootCorpse(CHEST_GUID)).toMatchObject({ status: "not_opened", reason: 130, hint: "Mining (2575) on Tin Seam: it needs a tool you do not carry: mining pick" });
    refusal = castFailed(31, MINING, 49);
    expect(await w.client.lootCorpse(CHEST_GUID)).toMatchObject({ status: "not_opened", hint: "Mining (2575) on Tin Seam: it takes Mining 65 and yours is 10" });
    await done(w);

    const bare = await world([chestCreate, nodeQuery()]);
    const r = await bare.client.lootCorpse(CHEST_GUID);
    expect(r).toMatchObject({ status: "not_opened", hint: "Tin Seam: it takes Mining, which you have not learned; nothing was sent" });
    expect(bare.stub.actions.some((a) => a.action === "cast_spell")).toBe(false);
    await done(bare);
  });

  test("interact names the skill and lootCorpse", async () => {
    const w = await world([chestCreate, nodeQuery()]);
    const r = await w.client.interact(CHEST_GUID);
    expect(r).toMatchObject({ ok: false, status: "chest" });
    expect((r as { hint: string }).hint).toContain("gathered with Mining");
    await done(w);
  });
});

describe("a loot window a spell opened", () => {
  test("is emptied as it stands, with no second loot sent", async () => {
    const skinned = frame(20, "SMSG_LOOT_RESPONSE", { guid: CREATURE_GUID, lootType: 6, gold: 0, items: [{ slot: 0, itemId: 5, count: 1, slotType: 4 }] });
    const w = await world([skinned], (stub, a) => {
      if (a === "loot_release") push(stub, itemPushed(32, 5), release(33, CREATURE_GUID));
    });
    expect(await w.client.lootCorpse(CREATURE_GUID)).toMatchObject({ ok: true, items: [{ itemId: 5, count: 1 }] });
    expect(w.stub.actions.map((a) => a.action)).not.toContain("loot_all");
    await done(w);
  });
});

describe("a corpse with another cast of ours at it", () => {
  // Looting right after the kill is every fight's end: a combat spell still
  // casting, queued or refused there must not hold it up or answer for it.
  const start = (seq: number, spellId: number) => frame(seq, "SMSG_SPELL_START", { casterGuid: SELF_GUID, spellId, castTimeMs: 3000, targetGuid: CREATURE_GUID });
  for (const [what, sent] of [
    ["started and not landed", [start(20, SMELT)]],
    ["not answered yet", []],
  ] as const) {
    test(`is looted at once: the cast ${what}`, async () => {
      const w = await world([mining, smelt], (stub, a) => {
        if (a === "cast_spell") push(stub, ...sent);
        if (a === "loot_all") push(stub, release(33, CREATURE_GUID));
      });
      await w.client.castSpell(SMELT, CREATURE_GUID);
      if (sent.length > 0) await w.client.events.waitFor((e) => e.seq === 20, { timeout: 2000, includeBuffered: true } as never).catch(() => {});
      const t = Date.now();
      expect(await w.client.lootCorpse(CREATURE_GUID, { timeout: 2000 })).toMatchObject({ status: "empty" });
      expect(Date.now() - t).toBeLessThan(500);
      expect(w.stub.actions.map((a) => a.action)).toContain("loot_all");
      await done(w);
    });
  }

  test("a skinning still casting is waited out, and its window emptied", async () => {
    const window = frame(31, "SMSG_LOOT_RESPONSE", { guid: CREATURE_GUID, lootType: 6, gold: 0, items: [{ slot: 0, itemId: 5, count: 1, slotType: 4 }] });
    const w = await world([learned(14, 8613, { name: "Skinning" })], (stub, a) => {
      if (a === "cast_spell") setTimeout(() => push(stub, go(30, 8613), window), 80);
      if (a === "loot_release") push(stub, itemPushed(32, 5), release(33, CREATURE_GUID));
    });
    await w.client.castSpell(8613, CREATURE_GUID);
    expect(await w.client.lootCorpse(CREATURE_GUID)).toMatchObject({ ok: true, items: [{ itemId: 5 }] });
    expect(w.stub.actions.map((a) => a.action)).not.toContain("loot_all");
    await done(w);
  });

  test("a pickpocket's window left open is not the corpse's", async () => {
    const picked = frame(20, "SMSG_LOOT_RESPONSE", { guid: CREATURE_GUID, lootType: 2, gold: 3, items: [] });
    const w = await world([picked], (stub, a) => {
      if (a === "loot_all") push(stub, release(33, CREATURE_GUID));
    });
    await w.client.lootCorpse(CREATURE_GUID, { timeout: 2000 });
    expect(w.stub.actions.map((a) => a.action)).toContain("loot_all");
    await done(w);
  });
});

describe("names of a recipe's items, asked for when wanted", () => {
  /** The item ids asked for, off the raw bodies. */
  const asked = (w: { stub: StubServer }): number[] =>
    w.stub.actions.filter((a) => a.action === "raw").map((a) => Buffer.from(String((a as { payload?: unknown }).payload), "hex").readUInt32LE(0));
  const settle = () => Bun.sleep(60);

  test("state.spell() asks once for what it could not name, and state.spells() never does", async () => {
    const w = await world([smelt], undefined);
    w.client.state.spells();
    await settle();
    expect(asked(w)).toEqual([]);
    expect(w.client.state.spell(SMELT)?.recipe?.reagents?.[0]?.name).toBeUndefined();
    w.client.state.spell(SMELT);
    await settle();
    expect(asked(w).sort()).toEqual([ORE, BAR]);
    push(w.stub, { ...oreQuery, seq: 40 });
    await w.client.events.waitFor((e) => e.seq === 40, { timeout: 2000 });
    expect(w.client.state.spell(SMELT)?.recipe?.reagents?.[0]?.name).toBe("Tin Ore");
    await done(w);
  });

  test("walking a long book leaves a dozen asks open, and the next read goes on from there", async () => {
    const book = Array.from({ length: 200 }, (_, i) => ({ spellId: 20_000 + i, name: `R${i}`, reagents: [{ itemId: 30_000 + i, count: 1 }] }));
    const w = await world([frame(14, "SMSG_INITIAL_SPELLS", { spells: book, cooldowns: [] })]);
    const walk = () => book.forEach((b) => w.client.state.spell(b.spellId));
    walk();
    walk();
    await settle();
    expect(asked(w)).toHaveLength(12);
    push(w.stub, ...asked(w).map((itemId, i) => frame(40 + i, "SMSG_ITEM_QUERY_SINGLE_RESPONSE", { itemId, found: true, name: `I${itemId}`, quality: 1 })));
    await w.client.events.waitFor((e) => e.seq === 51, { timeout: 2000 });
    walk();
    await settle();
    expect(new Set(asked(w)).size).toBe(24);
    await done(w);
  });

  test("a cast asks before it goes, so its refusal names what is short", async () => {
    const w = await world([smelt], (stub, a) => {
      if (a === "raw") push(stub, { ...oreQuery, seq: 40 });
      if (a === "cast_spell") push(stub, failedWith(41, SMELT, 100, { missingItem: ORE }));
    });
    await w.client.castSpell(SMELT);
    await w.client.events.waitFor((e) => e.seq === 41, { timeout: 2000, includeBuffered: true } as never).catch(() => {});
    expect(w.stub.actions.map((a) => a.action).slice(-3)).toEqual(["raw", "raw", "cast_spell"]);
    expect(w.client.drainActionHints().map((h) => h.hint).join()).toContain("you are short of Tin Ore (needs 2, you carry 0)");
    await done(w);
  });
});

describe("refusals in words", () => {
  const cases: [string, unknown[], string][] = [
    ["reagents", [failedWith(30, SMELT, 100, { missingItem: ORE })], "Smelt Tin (9001): you are short of Tin Ore (needs 2, you carry 0)"],
    ["requires_spell_focus", [failedWith(30, SMELT, 102, { spellFocus: 3 })], "Smelt Tin (9001): it must be cast beside a particular object (forge); none is in view"],
    ["no_room", [frame(29, "SMSG_INVENTORY_CHANGE_FAILURE", { result: 50 }), castFailed(30, SMELT, 27)], "Smelt Tin (9001): the server refused the item it makes: your bags are full"],
    // The lock's roll fails as the cast lands, after its SPELL_GO.
    ["try_again", [go(29, SMELT), castFailed(30, SMELT, 132)], "Smelt Tin (9001): the attempt failed, as it can at a low skill; cast it again"],
  ];
  for (const [status, sent, hint] of cases) {
    test(status, async () => {
      const w = await world([mining, smelt, oreQuery], (stub, a) => {
        if (a === "cast_spell") push(stub, ...sent);
      });
      await w.client.castSpell(SMELT);
      await w.client.events.waitFor((e) => e.seq === 30, { timeout: 2000 }).catch(() => {});
      expect(w.client.drainActionHints()).toMatchObject([{ action: "castSpell", status, hint }]);
      await done(w);
    });
  }

  test("the angler's two errors", async () => {
    const w = await world([]);
    push(w.stub, frame(40, "SMSG_FISH_NOT_HOOKED", {}), frame(41, "SMSG_FISH_ESCAPED", {}));
    await w.client.events.waitFor((e) => e.seq === 41, { timeout: 2000 });
    expect(w.client.drainActionHints().map((h) => [h.action, h.status])).toEqual([
      ["interact", "not_hooked"],
      ["castSpell", "fish_escaped"],
    ]);
    await done(w);
  });
});

describe("buySpell", () => {
  test("names the spells a profession's rank put in the book", async () => {
    const w = await world([], (stub, a) => {
      if (a === "trainer_buy_spell") push(stub, learned(30, MINING, { name: "Mining" }), frame(31, "SMSG_TRAINER_BUY_SUCCEEDED", { guid: CREATURE_GUID, spellId: 2581 }));
    });
    expect(await w.client.buySpell(CREATURE_GUID, 2581)).toMatchObject({ ok: true, spellId: 2581, learned: [{ spellId: MINING, name: "Mining" }] });
    await done(w);
  });
});

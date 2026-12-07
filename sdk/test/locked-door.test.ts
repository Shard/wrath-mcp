/**
 * A lock the client honours (module/PROTOCOL.md, `interact` and `cast_spell`,
 * `409 locked`): the module refuses a plain use of a locked door or button,
 * and an open-hand Opening spell at an object flagged locked, with nothing
 * sent. `interact` then uses a fitting key the character carries, in the bags
 * or on the keyring, as a client does (`use_item` of the key at the door);
 * without one it answers `locked` with what the lock takes. Frames are
 * hand-written from module/PROTOCOL.md's tables; names and ids are invented.
 */
import { describe, expect, test } from "bun:test";

import { connect, lockedHint, type WrathClient } from "../src/client";
import {
  BACKPACK_SLOT,
  castFailed,
  CHEST_GUID,
  chestCreate,
  chestLootResponse,
  frames,
  ITEM_GUID_HI,
  loginSequence,
  SELF_GUID,
  selfCreate,
} from "./fixtures";
import { startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const frame = (seq: number, opcode: string, data: unknown) => ({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
const push = (stub: StubServer, f: unknown) => stub.push(JSON.stringify(f));
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const DOOR_GUID = "17370386827624501";
const DOOR_ENTRY = 40124;
const KEY_ENTRY = 55601;
const KEY_SPELL = 4343;
const KEY_GUID_LO = 4401;
const KEY_GUID = ((BigInt(ITEM_GUID_HI) << 32n) | BigInt(KEY_GUID_LO)).toString();
const KEYRING_SLOT = 86;
const QUICK_OPEN = 6247;

/** The module's refusal: the door's entry and what its Lock.dbc row takes. */
const LOCKED = { ok: false, error: "locked", entry: DOOR_ENTRY, keys: [KEY_ENTRY], lockpick: 175 };

const doorCreate = frame(20, "SMSG_UPDATE_OBJECT", {
  blocks: 1,
  objects: [{ update: "create", guid: DOOR_GUID, objectType: "gameObject", pos: { x: 1, y: 1, z: 0, o: 0 }, fields: { entry: DOOR_ENTRY, goType: 0, goFlags: 0x22 } }],
});
const doorQuery = frame(21, "SMSG_GAMEOBJECT_QUERY_RESPONSE", { entry: DOOR_ENTRY, found: true, name: "Vault Door", type: 0, displayId: 412, castBarCaption: "" });
/** The key, in the backpack or on the keyring, and its tooltip with its own Opening spell. */
const keyAt = (slot: number) =>
  frame(22, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: SELF_GUID, fields: { [`invSlot${slot}Lo`]: KEY_GUID_LO, [`invSlot${slot}Hi`]: ITEM_GUID_HI } }] });
const keyCreate = frame(23, "SMSG_UPDATE_OBJECT", {
  blocks: 1,
  objects: [{ update: "create", guid: KEY_GUID, objectType: "item", fields: { entry: KEY_ENTRY, stackCount: 1 } }],
});
const keyQuery = frame(24, "SMSG_ITEM_QUERY_SINGLE_RESPONSE", {
  itemId: KEY_ENTRY,
  found: true,
  name: "Brass Vault Key",
  quality: 1,
  spells: [{ spellId: KEY_SPELL, trigger: 0, charges: 0, name: "Opening" }],
});

const NO_KEY =
  '"Vault Door" is locked: it opens only to its key, item 55601, which you do not carry, ' +
  "or to lockpicking 175 (Pick Lock cast at it); nothing was sent.";

async function inWorld(stub: StubServer, lastSeq: number): Promise<WrathClient> {
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  await client.createSession({ character: "Fenwick" });
  await client.events.waitFor((e) => e.seq === lastSeq, { timeout: 2000 });
  return client;
}

async function untilAction(stub: StubServer, action: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (stub.actions.some((a) => a.action === action)) return;
    await Bun.sleep(5);
  }
  throw new Error(`stub never saw action ${action}`);
}

describe("the locked hint", () => {
  test("names the key by name when the item cache has it, and lockpicking", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, doorCreate, doorQuery, keyCreate, keyQuery]) });
    const client = await inWorld(stub, keyQuery.seq);
    const lock = { entry: DOOR_ENTRY, keys: [KEY_ENTRY], lockpick: 175 };
    expect(lockedHint(client.state, DOOR_GUID, lock)).toBe(
      '"Vault Door" is locked: it opens only to its key, "Brass Vault Key" (item 55601), which you do not carry, ' +
        "or to lockpicking 175 (Pick Lock cast at it); nothing was sent.",
    );
    expect(lockedHint(client.state, DOOR_GUID, { entry: DOOR_ENTRY, keys: [], lockpick: undefined })).toBe(
      '"Vault Door" is locked, and no key or lockpicking opens it: something in the world does; nothing was sent.',
    );
    expect(lockedHint(client.state, "1", { entry: 9, keys: [], lockpick: 300 })).toBe(
      "game object 9 is locked: it opens only to lockpicking 300 (Pick Lock cast at it); nothing was sent.",
    );
    client.close();
    await stub.stop();
  });
});

describe("interact on a locked door", () => {
  test("without a key: locked, with what the lock takes, and nothing more sent", async () => {
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, doorCreate, doorQuery]),
      failAction: (a) => (a === "interact" ? json(LOCKED, 409) : undefined),
    });
    const client = await inWorld(stub, doorQuery.seq);
    const r = await client.interact(DOOR_GUID);
    expect(r).toEqual({ ok: false, status: "locked", entry: DOOR_ENTRY, keys: [KEY_ENTRY], lockpick: 175, hint: NO_KEY });
    expect(stub.actions.map((a) => a.action)).toEqual(["interact"]);
    expect(client.drainActionHints()).toMatchObject([{ action: "interact", status: "locked", hint: NO_KEY }]);
    client.close();
    await stub.stop();
  });

  test("a door with no key and no lockpicking says nothing a player carries opens it", async () => {
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, doorCreate, doorQuery]),
      failAction: (a) => (a === "interact" ? json({ ok: false, error: "locked", entry: DOOR_ENTRY, keys: [] }, 409) : undefined),
    });
    const client = await inWorld(stub, doorQuery.seq);
    const r = await client.interact("Vault Door");
    expect(r).toMatchObject({ ok: false, status: "locked", keys: [], lockpick: undefined });
    if (r.ok) throw new Error("unreachable");
    expect(r.hint).toBe('"Vault Door" is locked, and no key or lockpicking opens it: something in the world does; nothing was sent.');
    client.close();
    await stub.stop();
  });

  for (const [where, slot] of [
    ["the backpack", BACKPACK_SLOT],
    ["the keyring", KEYRING_SLOT],
  ] as const) {
    test(`with the key in ${where}: the key is used on the door`, async () => {
      const stub = startStub({
        onConnect: () => frames([...loginSequence, selfCreate, doorCreate, doorQuery, keyAt(slot), keyCreate, keyQuery]),
        failAction: (a) => (a === "interact" ? json(LOCKED, 409) : undefined),
      });
      const client = await inWorld(stub, keyQuery.seq);
      const pending = client.interact(DOOR_GUID);
      await untilAction(stub, "use_item");
      push(stub, frame(90, "SMSG_SPELL_START", { casterGuid: SELF_GUID, spellId: KEY_SPELL, castTimeMs: 0 }));
      push(stub, frame(91, "SMSG_SPELL_GO", { casterGuid: SELF_GUID, spellId: KEY_SPELL, hitGuids: [], misses: [] }));
      push(stub, frame(92, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: DOOR_GUID, fields: { goState: 0 } }] }));
      const r = await pending;
      expect(r).toMatchObject({ ok: true, action: "use_item", key: KEY_ENTRY, open: true });
      expect(stub.actions.map((a) => [a.action, a.bag, a.slot, a.targetGuid])).toEqual([
        ["interact", undefined, undefined, undefined],
        ["use_item", 255, slot, DOOR_GUID],
      ]);
      expect(client.drainActionHints()).toEqual([]);
      client.close();
      await stub.stop();
    });
  }

  test("the key's use refused comes back as useItem's refusal", async () => {
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, doorCreate, doorQuery, keyAt(BACKPACK_SLOT), keyCreate, keyQuery]),
      failAction: (a) => (a === "interact" ? json(LOCKED, 409) : undefined),
    });
    const client = await inWorld(stub, keyQuery.seq);
    const pending = client.interact(DOOR_GUID);
    await untilAction(stub, "use_item");
    push(stub, castFailed(90, KEY_SPELL, 50));
    expect(await pending).toMatchObject({ ok: false, status: "cast_failed", spellId: KEY_SPELL, result: 50 });
    client.close();
    await stub.stop();
  });

  test("an unlocked door is the plain use it always was", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, doorCreate, doorQuery]) });
    const client = await inWorld(stub, doorQuery.seq);
    expect(await client.interact(DOOR_GUID)).toMatchObject({ ok: true, action: "interact" });
    expect(stub.actions.map((a) => a.action)).toEqual(["interact"]);
    client.close();
    await stub.stop();
  });
});

describe("an Opening spell at an object flagged locked", () => {
  test("castSpell rejects with the lock's hint, reported as castSpell locked", async () => {
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, doorCreate, doorQuery]),
      failAction: (a) => (a === "cast_spell" ? json(LOCKED, 409) : undefined),
    });
    const client = await inWorld(stub, doorQuery.seq);
    await expect(client.castSpell(QUICK_OPEN, DOOR_GUID)).rejects.toThrow(`castSpell locked: ${NO_KEY}`);
    expect(client.drainActionHints()).toMatchObject([{ action: "castSpell", status: "locked", hint: NO_KEY }]);
    client.close();
    await stub.stop();
  });

  test("with the key carried, the hint says interact uses it", async () => {
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, doorCreate, doorQuery, keyAt(KEYRING_SLOT), keyCreate, keyQuery]),
      failAction: (a) => (a === "cast_spell" ? json(LOCKED, 409) : undefined),
    });
    const client = await inWorld(stub, keyQuery.seq);
    await expect(client.castSpell(QUICK_OPEN, DOOR_GUID)).rejects.toThrow(
      `"Vault Door" is locked: it opens only to its key, "Brass Vault Key" (item 55601), which you carry: interact("${DOOR_GUID}") uses it, ` +
        "or to lockpicking 175 (Pick Lock cast at it); nothing was sent.",
    );
    client.close();
    await stub.stop();
  });

  test("lootCorpse on a chest flagged locked, no key: locked, the ladder stops at the first refusal", async () => {
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, chestCreate]),
      failAction: (a) => (a === "cast_spell" ? json({ ok: false, error: "locked", entry: 7001, keys: [], lockpick: 1 }, 409) : undefined),
    });
    const client = await inWorld(stub, chestCreate.seq);
    const loot = await client.lootCorpse(CHEST_GUID, { timeout: 2000 });
    expect(loot).toMatchObject({ ok: false, status: "locked", gold: 0, items: [], keys: [], lockpick: 1 });
    if (loot.status !== "locked") throw new Error("unreachable");
    expect(loot.hint).toBe("game object 7001 is locked: it opens only to lockpicking 1 (Pick Lock cast at it); nothing was sent.");
    expect(stub.actions.map((a) => a.action)).toEqual(["cast_spell"]);
    client.close();
    await stub.stop();
  });

  test("lootCorpse on a chest already open (a rogue's Pick Lock) empties the window, nothing cast", async () => {
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, chestCreate, chestLootResponse(30, 25)]),
      failAction: (a) => (a === "cast_spell" ? json({ ok: false, error: "locked", entry: 7001, keys: [], lockpick: 1 }, 409) : undefined),
    });
    const client = await inWorld(stub, 30);
    const pending = client.lootCorpse(CHEST_GUID, { timeout: 2000 });
    await untilAction(stub, "loot_release");
    push(stub, frame(92, "SMSG_LOOT_RELEASE_RESPONSE", { guid: CHEST_GUID }));
    expect(await pending).toMatchObject({ gold: 25 });
    expect(stub.actions.map((a) => a.action)).toEqual(["loot_item", "loot_money", "loot_release"]);
    client.close();
    await stub.stop();
  });

  test("the castSpell hint fits the harness block's 320 characters at its longest", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, keyAt(KEYRING_SLOT), keyCreate, keyQuery]) });
    const client = await inWorld(stub, keyQuery.seq);
    const long = { entry: 4_000_000_000, keys: [KEY_ENTRY, 4_000_000_001], lockpick: 5000 };
    const guid = "17370386827624595";
    const h = lockedHint(client.state, guid, long, `lootCorpse("${guid}")`);
    expect(h.length).toBeLessThanOrEqual(320);
    client.close();
    await stub.stop();
  });

  test("lootCorpse on a chest flagged locked, key carried: the key is used and the window emptied", async () => {
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, chestCreate, keyAt(KEYRING_SLOT), keyCreate, keyQuery]),
      failAction: (a) => (a === "cast_spell" ? json({ ok: false, error: "locked", entry: 7001, keys: [KEY_ENTRY] }, 409) : undefined),
    });
    const client = await inWorld(stub, keyQuery.seq);
    const pending = client.lootCorpse(CHEST_GUID, { timeout: 2000 });
    await untilAction(stub, "use_item");
    expect(stub.actions.find((a) => a.action === "use_item")).toMatchObject({ bag: 255, slot: KEYRING_SLOT, targetGuid: CHEST_GUID });
    push(stub, frame(90, "SMSG_SPELL_START", { casterGuid: SELF_GUID, spellId: KEY_SPELL, castTimeMs: 0 }));
    push(stub, chestLootResponse(91, 25));
    await untilAction(stub, "loot_release");
    push(stub, frame(92, "SMSG_LOOT_RELEASE_RESPONSE", { guid: CHEST_GUID }));
    expect(await pending).toMatchObject({ gold: 25 });
    expect(stub.actions.map((a) => a.action)).toEqual(["cast_spell", "use_item", "loot_item", "loot_money", "loot_release"]);
    client.close();
    await stub.stop();
  });
});

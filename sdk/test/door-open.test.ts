/**
 * Opening a locked door is a cast: a key's Opening spell (`interact` uses a
 * carried key) or a rogue's Pick Lock (`castSpell` at the door), a few
 * seconds long, cancelled by moving, after which the door stands open only
 * a few seconds. So a cast at a door or button is waited out: the call
 * resolves when the cast went off, with the door's state as every client in
 * range is sent it (`goState`), or with the interrupt or refusal that ended
 * it. And a shut door's move hint says what opens it by what the client
 * holds of it: its flags and the lock a refusal named. Frames are
 * hand-written from module/PROTOCOL.md's tables; names and ids are invented.
 */
import { describe, expect, test } from "bun:test";

import { connect, doorHint, type WrathClient } from "../src/client";
import { castFailed, frames, ITEM_GUID_HI, loginSequence, SELF_GUID, selfCreate } from "./fixtures";
import { startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const frame = (seq: number, opcode: string, data: unknown) => ({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
const push = (stub: StubServer, f: unknown) => stub.push(JSON.stringify(f));
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const DOOR_GUID = "17370386827624501";
const DOOR_ENTRY = 40124;
const KEY_ENTRY = 55601;
const KEY_SPELL = 4343;
const PICK_LOCK = 1804;
const KEY_GUID_LO = 4401;
const KEY_GUID = ((BigInt(ITEM_GUID_HI) << 32n) | BigInt(KEY_GUID_LO)).toString();
const KEYRING_SLOT = 86;
const INTERRUPTED = 40;
const ALREADY_OPEN = 8;

const LOCKED = { ok: false, error: "locked", entry: DOOR_ENTRY, keys: [KEY_ENTRY], lockpick: 175 };

/** The door, shut (`goState` 1) and flagged locked (0x02) unless `flags` says otherwise. */
const doorCreate = (flags = 0x22) =>
  frame(20, "SMSG_UPDATE_OBJECT", {
    blocks: 1,
    objects: [
      {
        update: "create",
        guid: DOOR_GUID,
        objectType: "gameObject",
        pos: { x: 1, y: 1, z: 0, o: 0 },
        fields: { entry: DOOR_ENTRY, goType: 0, goFlags: flags, goState: 1 },
      },
    ],
  });
const doorQuery = frame(21, "SMSG_GAMEOBJECT_QUERY_RESPONSE", { entry: DOOR_ENTRY, found: true, name: "Vault Door", type: 0, displayId: 412, castBarCaption: "" });
const keyOnKeyring = frame(22, "SMSG_UPDATE_OBJECT", {
  blocks: 1,
  objects: [{ update: "values", guid: SELF_GUID, fields: { [`invSlot${KEYRING_SLOT}Lo`]: KEY_GUID_LO, [`invSlot${KEYRING_SLOT}Hi`]: ITEM_GUID_HI } }],
});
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
const withKey = (flags?: number) => [...loginSequence, selfCreate, doorCreate(flags), doorQuery, keyOnKeyring, keyCreate, keyQuery];

const start = (seq: number, spellId: number, castTimeMs = 50) => frame(seq, "SMSG_SPELL_START", { casterGuid: SELF_GUID, spellId, castTimeMs });
const go = (seq: number, spellId: number) => frame(seq, "SMSG_SPELL_GO", { casterGuid: SELF_GUID, spellId, hitGuids: [], misses: [] });
const failure = (seq: number, spellId: number, result: number) => frame(seq, "SMSG_SPELL_FAILURE", { casterGuid: SELF_GUID, spellId, result });
const doorState = (seq: number, goState: number) =>
  frame(seq, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: DOOR_GUID, fields: { goState } }] });

const OPEN_NOTE = '"Vault Door" is open now; it closes again on its own after a few seconds, so go through at once';

async function inWorld(stub: StubServer, lastSeq: number): Promise<WrathClient> {
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  await client.createSession({ character: "Fenwick" });
  await client.events.waitFor((e) => e.seq === lastSeq, { timeout: 2000 });
  return client;
}

async function untilAction(stub: StubServer, action: string, count = 1): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (stub.actions.filter((a) => a.action === action).length >= count) return;
    await Bun.sleep(5);
  }
  throw new Error(`stub never saw action ${action}`);
}

const lockedStub = (onConnect: () => string[]) =>
  startStub({ onConnect, failAction: (a) => (a === "interact" ? json(LOCKED, 409) : undefined) });

describe("useItem of a key aimed at a door waits out the key's cast", () => {
  test("the door opening: open, and the same note interact gives", async () => {
    const stub = startStub({ onConnect: () => frames(withKey()) });
    const client = await inWorld(stub, keyQuery.seq);
    let settled = false;
    const pending = client.useItem("Brass Vault Key", DOOR_GUID).finally(() => (settled = true));
    await untilAction(stub, "use_item");
    push(stub, start(90, KEY_SPELL));
    await Bun.sleep(20);
    // The cast has begun and not ended: the call has not answered yet.
    expect(settled).toBe(false);
    push(stub, go(91, KEY_SPELL));
    push(stub, doorState(92, 0));
    expect(await pending).toMatchObject({ ok: true, action: "use_item", open: true, note: OPEN_NOTE });
    expect(stub.actions.find((a) => a.action === "use_item")).toMatchObject({ bag: 255, slot: KEYRING_SLOT, targetGuid: DOOR_GUID });
    client.close();
    await stub.stop();
  });

  test("an interrupt: cast_failed with the hint, tallied for useItem", async () => {
    const stub = startStub({ onConnect: () => frames(withKey()) });
    const client = await inWorld(stub, keyQuery.seq);
    const pending = client.useItem("Brass Vault Key", DOOR_GUID);
    await untilAction(stub, "use_item");
    push(stub, start(90, KEY_SPELL, 5000));
    push(stub, failure(91, KEY_SPELL, INTERRUPTED));
    const r = await pending;
    expect(r).toMatchObject({ ok: false, status: "cast_failed", spellId: KEY_SPELL, reason: "interrupted" });
    expect(client.drainActionHints()).toMatchObject([{ action: "useItem", status: "cast_failed" }]);
    client.close();
    await stub.stop();
  });
});

describe("interact with a carried key waits out the key's cast", () => {
  test("the door opening: open, and a note that it closes again", async () => {
    const stub = lockedStub(() => frames(withKey()));
    const client = await inWorld(stub, keyQuery.seq);
    let settled = false;
    const pending = client.interact(DOOR_GUID).finally(() => (settled = true));
    await untilAction(stub, "use_item");
    push(stub, start(90, KEY_SPELL));
    await Bun.sleep(20);
    // The cast has begun and not ended: the call has not answered yet.
    expect(settled).toBe(false);
    push(stub, go(91, KEY_SPELL));
    push(stub, doorState(92, 0));
    const r = await pending;
    expect(r).toMatchObject({ ok: true, action: "use_item", key: KEY_ENTRY, open: true, note: OPEN_NOTE });
    expect(stub.actions.find((a) => a.action === "use_item")).toMatchObject({ bag: 255, slot: KEYRING_SLOT, targetGuid: DOOR_GUID });
    expect(client.drainActionHints()).toEqual([]);
    client.close();
    await stub.stop();
  });

  test("the cast went off and the door still shows shut: open false, said", async () => {
    const stub = lockedStub(() => frames(withKey()));
    const client = await inWorld(stub, keyQuery.seq);
    const pending = client.interact(DOOR_GUID);
    await untilAction(stub, "use_item");
    push(stub, start(90, KEY_SPELL));
    push(stub, go(91, KEY_SPELL));
    expect(await pending).toMatchObject({ ok: true, key: KEY_ENTRY, open: false, note: 'the cast went off, but "Vault Door" still shows closed' });
    client.close();
    await stub.stop();
  });

  test("an interrupt with no move of ours: cast_failed, the server named no cause", async () => {
    const stub = lockedStub(() => frames(withKey()));
    const client = await inWorld(stub, keyQuery.seq);
    const pending = client.interact(DOOR_GUID);
    await untilAction(stub, "use_item");
    push(stub, start(90, KEY_SPELL, 5000));
    push(stub, failure(91, KEY_SPELL, INTERRUPTED));
    const hint =
      '"Brass Vault Key" (spell 4343) did not open "Vault Door": the 5s cast was interrupted, and the server names no cause; ' +
      "a hit or an interrupt effect ends some casts";
    expect(await pending).toEqual({ ok: false, status: "cast_failed", spellId: KEY_SPELL, result: INTERRUPTED, reason: "interrupted", hint });
    expect(client.drainActionHints()).toMatchObject([{ action: "interact", status: "cast_failed", hint }]);
    client.close();
    await stub.stop();
  });

  test("an interrupt after a move of ours during the cast says the move ended it", async () => {
    const stub = lockedStub(() => frames(withKey()));
    const client = await inWorld(stub, keyQuery.seq);
    const pending = client.interact(DOOR_GUID);
    await untilAction(stub, "use_item");
    push(stub, start(90, KEY_SPELL, 5000));
    await Bun.sleep(20);
    void client.moveToAsync({ x: 5, y: 5, z: 0 }).catch(() => {});
    await untilAction(stub, "move_to");
    push(stub, failure(91, KEY_SPELL, INTERRUPTED));
    const r = await pending;
    expect(r).toMatchObject({ ok: false, status: "cast_failed", reason: "interrupted" });
    if (r.ok) throw new Error("unreachable");
    expect(r.hint).toBe(
      '"Brass Vault Key" (spell 4343) did not open "Vault Door": the 5s cast was interrupted because you moved during it; ' +
        "stand still until the call returns",
    );
    client.close();
    await stub.stop();
  });

  test("already_open at the cast's end is the answer, not the interrupt that follows it", async () => {
    const stub = lockedStub(() => frames(withKey()));
    const client = await inWorld(stub, keyQuery.seq);
    const pending = client.interact(DOOR_GUID);
    await untilAction(stub, "use_item");
    push(stub, start(90, KEY_SPELL));
    push(stub, castFailed(91, KEY_SPELL, ALREADY_OPEN));
    push(stub, failure(92, KEY_SPELL, INTERRUPTED));
    expect(await pending).toEqual({
      ok: false,
      status: "cast_failed",
      spellId: KEY_SPELL,
      result: ALREADY_OPEN,
      reason: "already_open",
      hint: '"Brass Vault Key" (spell 4343) did not open "Vault Door": it is open already (already_open); go through before it closes again',
    });
    client.close();
    await stub.stop();
  });

  test("a refusal after the go (the lock checked again in the effect) is a failure", async () => {
    const stub = lockedStub(() => frames(withKey()));
    const client = await inWorld(stub, keyQuery.seq);
    const pending = client.interact(DOOR_GUID);
    await untilAction(stub, "use_item");
    push(stub, start(90, KEY_SPELL));
    push(stub, go(91, KEY_SPELL));
    push(stub, castFailed(92, KEY_SPELL, 12));
    expect(await pending).toMatchObject({ ok: false, status: "cast_failed", spellId: KEY_SPELL, result: 12, reason: "bad_targets" });
    client.close();
    await stub.stop();
  });

  test("useItem takes a key on the keyring by its name", async () => {
    const stub = startStub({ onConnect: () => frames(withKey()) });
    const client = await inWorld(stub, keyQuery.seq);
    const pending = client.useItem("Brass Vault Key", DOOR_GUID);
    await untilAction(stub, "use_item");
    expect(stub.actions.find((a) => a.action === "use_item")).toMatchObject({ bag: 255, slot: KEYRING_SLOT, targetGuid: DOOR_GUID });
    push(stub, start(90, KEY_SPELL));
    expect(await pending).toMatchObject({ ok: true, action: "use_item" });
    client.close();
    await stub.stop();
  });
});

describe("castSpell at a door or button is waited out", () => {
  test("Pick Lock: resolves when the cast went off, with the door open, and no verdict line besides", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, doorCreate(), doorQuery]) });
    const client = await inWorld(stub, doorQuery.seq);
    const pending = client.castSpell(PICK_LOCK, DOOR_GUID);
    await untilAction(stub, "cast_spell");
    push(stub, start(90, PICK_LOCK));
    push(stub, go(91, PICK_LOCK));
    push(stub, doorState(92, 0));
    expect(await pending).toMatchObject({ ok: true, action: "cast_spell", open: true, note: OPEN_NOTE });
    expect(client.drainActionHints()).toEqual([]);
    client.close();
    await stub.stop();
  });

  test("Pick Lock interrupted: cast_failed in the result, one hint line", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, doorCreate(), doorQuery]) });
    const client = await inWorld(stub, doorQuery.seq);
    const pending = client.castSpell(PICK_LOCK, DOOR_GUID);
    await untilAction(stub, "cast_spell");
    push(stub, start(90, PICK_LOCK, 5000));
    push(stub, failure(91, PICK_LOCK, INTERRUPTED));
    const r = await pending;
    expect(r).toMatchObject({ ok: false, status: "cast_failed", spellId: PICK_LOCK, reason: "interrupted" });
    if (r.ok) throw new Error("unreachable");
    expect(r.hint).toStartWith('spell 1804 did not open "Vault Door": the 5s cast was interrupted');
    await Bun.sleep(400);
    expect(client.drainActionHints()).toMatchObject([{ action: "castSpell", status: "interrupted", hint: r.hint }]);
    client.close();
    await stub.stop();
  });

  test("a cast at anything else still answers at dispatch", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    expect(await client.castSpell(133, SELF_GUID)).toMatchObject({ ok: true, action: "cast_spell" });
    expect((await client.castSpell(133, SELF_GUID)) as object).not.toHaveProperty("open");
    client.close();
    await stub.stop();
  });
});

describe("a shut door's move hint says what opens it, by what the client holds", () => {
  const target = { x: 10, y: 10, z: 0 };
  const moveDone = (seq: number, moveId: number) =>
    frame(seq, "WB_MOVE_RESULT", {
      moveId,
      status: "path_incomplete",
      pos: { x: 0, y: 0, z: 0, o: 0 },
      reachedPos: { x: 0.5, y: 0.5, z: 0 },
      door: { guid: DOOR_GUID, entry: DOOR_ENTRY, x: 1, y: 1, z: 0 },
    });
  const head = "a closed door, Vault Door (entry 40124), at (1.0, 1.0, z 0.0) stands across the route to (10.0, 10.0); " +
    "the walk stops short of it at reachedPos (0.5, 0.5, z 0.0). ";

  async function moveHint(stub: StubServer, client: WrathClient, n: number): Promise<string | undefined> {
    // A new point each time: the same refused point again is not re-sent.
    const pending = client.moveTo({ ...target, x: target.x + n - 1 });
    await untilAction(stub, "move_to", n);
    push(stub, moveDone(100 + n, n));
    return (await pending).hint;
  }

  test("a door with no flag and no known lock: interact", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, doorCreate(0x20), doorQuery]) });
    const client = await inWorld(stub, doorQuery.seq);
    expect(await moveHint(stub, client, 1)).toEndWith(`Open it with interact("${DOOR_GUID}"), or find what opens it.`);
    client.close();
    await stub.stop();
  });

  test("flagged locked, lock not yet named: interact uses a key or says what the lock takes", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, doorCreate(), doorQuery]) });
    const client = await inWorld(stub, doorQuery.seq);
    expect(await moveHint(stub, client, 1)).toEndWith(
      `It is locked: interact("${DOOR_GUID}") uses its key if you carry it, or names what opens it.`,
    );
    client.close();
    await stub.stop();
  });

  test("a lock a refusal named: lockpicking only, a carried key, nothing a player carries", async () => {
    let body: unknown = { ok: false, error: "locked", entry: DOOR_ENTRY, keys: [], lockpick: 175 };
    const stub = startStub({
      onConnect: () => frames([...loginSequence, selfCreate, doorCreate(), doorQuery]),
      failAction: (a) => (a === "interact" ? json(body, 409) : undefined),
    });
    const client = await inWorld(stub, doorQuery.seq);
    await client.interact(DOOR_GUID);
    expect(await moveHint(stub, client, 1)).toEndWith("It is locked: only lockpicking 175 (Pick Lock) opens it.");
    body = { ok: false, error: "locked", entry: DOOR_ENTRY, keys: [KEY_ENTRY], lockpick: 175 };
    await client.interact(DOOR_GUID);
    expect(await moveHint(stub, client, 2)).toEndWith(
      "It is locked: only its key (item 55601, not carried) or lockpicking 175 (Pick Lock) opens it.",
    );
    body = { ok: false, error: "locked", entry: DOOR_ENTRY, keys: [] };
    await client.interact(DOOR_GUID);
    expect(await moveHint(stub, client, 3)).toEndWith(
      "It is locked, and no key or lockpicking opens it: something in the world does.",
    );
    client.close();
    await stub.stop();
  });

  test("a lock named while flagged is stale once the flag is gone; a key carried is named as the way", async () => {
    const stub = startStub({
      onConnect: () => frames(withKey()),
      failAction: (a) => (a === "interact" ? json(LOCKED, 409) : undefined),
    });
    const client = await inWorld(stub, keyQuery.seq);
    // The key's use goes out; silence answers it after the verdict window, so cut it short.
    const used = client.interact(DOOR_GUID);
    await untilAction(stub, "use_item");
    push(stub, castFailed(90, KEY_SPELL, 51));
    await used;
    expect(await moveHint(stub, client, 1)).toEndWith(`It is locked, and you carry its key: interact("${DOOR_GUID}") uses it.`);
    // An instance script cleared the flag: the door opens to a click now.
    push(stub, frame(95, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid: DOOR_GUID, fields: { goFlags: 0x20 } }] }));
    await client.events.waitFor((e) => e.seq === 95, { timeout: 2000 });
    expect(await moveHint(stub, client, 2)).toEndWith(`Open it with interact("${DOOR_GUID}"), or find what opens it.`);
    client.close();
    await stub.stop();
  });

  test("a door a client cannot click is not sent to interact", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, doorCreate(0x30), doorQuery]) });
    const client = await inWorld(stub, doorQuery.seq);
    expect(await moveHint(stub, client, 1)).toBe(
      `${head}It cannot be clicked, so interact does not open it; find what opens it.`,
    );
    client.close();
    await stub.stop();
  });

  test("every ending fits the harness block's 320 characters with world-sized coordinates and a long name", () => {
    const far = { guid: "17370386827624595", entry: 190765, x: -11161.35, y: -10950.25, z: -1261.5 };
    const d = { moveId: 1, status: "path_incomplete", pos: { x: 0, y: 0, z: 0, o: 0 }, reachedPos: { x: -11210.5, y: -10960.25, z: -1261.5 }, door: far };
    for (const opens of [
      "It is locked: only its key (item 55601, not carried) or lockpicking 375 (Pick Lock) opens it.",
      `It is locked: interact("${far.guid}") uses its key if you carry it, or names what opens it.`,
      "It is locked, and no key or lockpicking opens it: something in the world does.",
    ]) {
      expect(doorHint({ x: -11200.5, y: -10950.5, z: 1140.5 }, d as never, "Sluice Gate Of The Lower Deeps", opens).length).toBeLessThanOrEqual(320);
    }
  });
});

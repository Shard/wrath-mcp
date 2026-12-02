/**
 * Hints that said the wrong thing for the case in a party's dungeon run: a
 * boss flagged out of reach read as most likely dead, a form a fight forced
 * on the party did not name itself, a move to a running add read as a route
 * to find round ramps and doors, and an item that acts on another item read
 * as missing. Every frame is hand-written from module/PROTOCOL.md's tables
 * with invented names, ids and positions.
 */
import { describe, expect, test } from "bun:test";

import { connect, MOVE_HINTS, type WrathClient } from "../src/client";
import {
  CREATURE_GUID,
  creatureCreate,
  creatureQuery,
  frames,
  inventorySlot,
  itemCreate,
  itemQuery,
  loginSequence,
  SELF_GUID,
  selfCreate,
} from "./fixtures";
import { startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const frame = (seq: number, opcode: string, data: unknown) => ({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
const push = (stub: StubServer, f: unknown) => stub.push(JSON.stringify(f));
const values = (seq: number, guid: string, fields: Record<string, number>) =>
  frame(seq, "SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "values", guid, fields }] });
const castFailed = (seq: number, spellId: number, result: number) => frame(seq, "SMSG_CAST_FAILED", { spellId, result });

const FROST_LANCE = 7322;
const HOCK = 1715;
const USE_SPELL = 4242;
const SPELLS = frame(16, "SMSG_INITIAL_SPELLS", {
  spells: [
    { spellId: FROST_LANCE, rank: 4, name: "Frost Lance" },
    { spellId: HOCK, rank: 1, name: "Hock" },
  ],
  cooldowns: [],
});
/** The charm's tooltip naming an on-use spell, so `useItem` reads the cast's verdict. */
const usableCharm = {
  ...(itemQuery as object),
  data: { ...(itemQuery as { data: object }).data, spells: [{ spellId: USE_SPELL, trigger: 0, charges: 0, name: "Gritstone" }] },
};
const world = () => frames([...loginSequence, SPELLS, selfCreate, creatureCreate, creatureQuery, inventorySlot, itemCreate, usableCharm]);

async function inWorld(stub: StubServer): Promise<WrathClient> {
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  await client.createSession({ character: "Fenwick" });
  await client.events.waitFor((e) => e.opcode === "SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
  return client;
}

async function folded(client: WrathClient, opcode: string, seq: number): Promise<void> {
  await client.events.waitFor((e) => e.opcode === opcode && e.seq === seq, { timeout: 2000 });
}

async function untilAction(stub: StubServer, action: string, count = 1): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (stub.actions.filter((a) => a.action === action).length >= count) return;
    await Bun.sleep(5);
  }
  throw new Error(`stub never saw action ${action}`);
}

/** Cast at the creature, have the server refuse it with `result`, and read the tallied hint. */
function refuser(client: WrathClient, stub: StubServer) {
  let seq = 60;
  return async (spellId: number, result: number): Promise<string> => {
    await client.castSpell(spellId, CREATURE_GUID);
    push(stub, castFailed(seq, spellId, result));
    await folded(client, "SMSG_CAST_FAILED", seq++);
    const [h] = client.drainActionHints();
    return `${h!.status}: ${h!.hint}`;
  };
}

describe("bad_targets on a unit whose flags put it out of reach", () => {
  // A boss channelling out of the fight: Frost Lance and Taunt read "commonly
  // it is dead" for a boss at full health, flagged not attackable and not
  // selectable, about 20 times.
  test("the flags are named while they are set, and the generic list once they clear", async () => {
    const stub = startStub({ onConnect: world });
    const client = await inWorld(stub);
    const refuse = refuser(client, stub);
    push(stub, values(50, CREATURE_GUID, { unitFlags: 0x0200_0002 }));
    await folded(client, "SMSG_UPDATE_OBJECT", 50);
    expect(await refuse(FROST_LANCE, 12)).toBe(
      "bad_targets: Frost Lance (7322) on Thistlebore: the target is marked not attackable and not selectable right now " +
        "(its unit flags), and the server refuses spells on it while it is",
    );
    push(stub, values(51, CREATURE_GUID, { unitFlags: 0x0000_0100 }));
    await folded(client, "SMSG_UPDATE_OBJECT", 51);
    expect(await refuse(FROST_LANCE, 12)).toBe(
      "bad_targets: Frost Lance (7322) on Thistlebore: the target is marked immune to players right now " +
        "(its unit flags), and the server refuses spells on it while it is",
    );
    // A dormant guard spawned out of the fight: all three, and immune to NPCs (0x200) unnamed.
    push(stub, values(53, CREATURE_GUID, { unitFlags: 0x0200_0306 }));
    await folded(client, "SMSG_UPDATE_OBJECT", 53);
    expect(await refuse(FROST_LANCE, 12)).toBe(
      "bad_targets: Frost Lance (7322) on Thistlebore: the target is marked not attackable, not selectable and immune to players " +
        "right now (its unit flags), and the server refuses spells on it while it is",
    );
    // In combat (UNIT_FLAG_IN_COMBAT) is no such flag.
    push(stub, values(52, CREATURE_GUID, { unitFlags: 0x0008_0000 }));
    await folded(client, "SMSG_UPDATE_OBJECT", 52);
    expect(await refuse(FROST_LANCE, 12)).toBe(
      "bad_targets: Frost Lance (7322) on Thistlebore: this spell cannot take that target: it is a friend and the spell hits only enemies " +
        "(or an enemy, and the spell is a friendly one), it is alive and the spell wants a dead one " +
        "(or dead, and the spell wants a living one), or there is none and the spell needs one",
    );
    client.close();
    await stub.stop();
  });
});

describe("not_shapeshift and only_shapeshift name the form you are in", () => {
  // A form a boss forced on the whole party: ~35 of the party's own spells
  // refused not_shapeshift while the form's spells sat in each book.
  test("with a form observed, its name and id and where its spells are; with none, the words they had", async () => {
    const stub = startStub({ onConnect: world });
    const client = await inWorld(stub);
    const refuse = refuser(client, stub);
    expect(await refuse(FROST_LANCE, 68)).toBe("not_shapeshift: Frost Lance (7322) on Thistlebore: it cannot be cast in your current stance or form");
    push(stub, values(50, SELF_GUID, { shapeshiftForm: 7 }));
    await folded(client, "SMSG_UPDATE_OBJECT", 50);
    expect(await refuse(FROST_LANCE, 68)).toBe(
      "not_shapeshift: Frost Lance (7322) on Thistlebore: you are in ghoul (form 7, state.self.shapeshiftForm), " +
        "and this spell cannot be cast in it; a form can bring spells of its own into state.spells()",
    );
    expect(await refuse(HOCK, 94)).toBe(
      "only_shapeshift: Hock (1715) on Thistlebore: needs a different stance or form: you are in ghoul " +
        "(form 7, state.self.shapeshiftForm); a form can bring spells of its own into state.spells()",
    );
    push(stub, values(51, SELF_GUID, { shapeshiftForm: 0 }));
    await folded(client, "SMSG_UPDATE_OBJECT", 51);
    expect(await refuse(HOCK, 94)).toBe("only_shapeshift: Hock (1715) on Thistlebore: needs a different stance or form");
    client.close();
    await stub.stop();
  });
});

describe("path_incomplete on a move to a unit", () => {
  const UNSTUCK = 'With no way out, unstuck() is the game\'s "I\'m stuck".';
  const pos = { x: 0, y: 0, z: 0, o: 0, map: 0 };

  test("names the unit and the yards across from where it stood, and says nothing moved", async () => {
    const stub = startStub({ onConnect: world });
    const client = await inWorld(stub);
    const pending = client.moveTo(CREATURE_GUID);
    await untilAction(stub, "move_to");
    expect(stub.actions.find((a) => a.action === "move_to")).toMatchObject({ x: -1200, y: 980, guid: CREATURE_GUID });
    push(stub, frame(90, "WB_MOVE_RESULT", {
      moveId: 1,
      status: "path_incomplete",
      pos: { x: -1234.5, y: 987.25, z: 42.125, o: 0 },
      reachedPos: { x: -1202.4, y: 981.5, z: 42.2 },
    }));
    const r = await pending;
    const hint =
      "the walkable mesh has no continuous route to (-1200.0, 980.0), where Thistlebore stood when the move was asked; " +
      "it ends at reachedPos (-1202.4, 981.5, z 42.2), 2.8y across from that point. The move was refused before a step, " +
      `so you have not moved. The module already tried one subdivision. A unit's position is read again on each call. ${UNSTUCK}`;
    expect(r).toMatchObject({ ok: false, status: "path_incomplete", hint });
    expect(client.drainActionHints()).toMatchObject([{ action: "moveTo", status: "path_incomplete", hint }]);
    client.close();
    await stub.stop();
  });

  test("a point keeps its route-around words; a walked verdict does not say nothing moved", () => {
    const p = { x: 10, y: 20, z: 5 };
    expect(MOVE_HINTS.path_incomplete!(p, { pos, reachedPos: { x: 10, y: 23, z: 5 } } as never)).toBe(
      "the walkable mesh has no continuous route to (10.0, 20.0); it ends at reachedPos (10.0, 23.0, z 5.0). " +
        "The module already tried one subdivision. Route around (a road, a ramp, a door) or approach from another side.",
    );
    expect(MOVE_HINTS.path_incomplete!(p, { pos, pathLength: 12 } as never, "Thistlebore")).toBe(
      "the walkable mesh has no continuous route to (10.0, 20.0), where Thistlebore stood when the move was asked. " +
        "The module already tried one subdivision. A unit's position is read again on each call.",
    );
  });
});

describe("useItem item_not_found with no item to act on", () => {
  // A rogue's weapon poison used from the bag with no targetItem: the core
  // answers item_not_found, which read as the poison itself missing.
  test("says the spell needs an item and where to pass it", async () => {
    const stub = startStub({ onConnect: world });
    const client = await inWorld(stub);
    const pending = client.useItem("Gritstone Charm");
    await untilAction(stub, "use_item");
    push(stub, castFailed(90, USE_SPELL, 44));
    const used = await pending;
    expect(used).toMatchObject({ ok: false, status: "cast_failed", reason: "item_not_found" });
    if (used.ok || used.status !== "cast_failed") throw new Error("unreachable");
    expect(used.hint).toBe(
      `"Gritstone Charm" was not used: the server refused its spell ${USE_SPELL} before the cast began (item_not_found: ` +
        "its spell needs an item to act on; pass it as options.targetItem (a name, a guid, or { bag, slot }; worn slots are bag 255, " +
        "the main hand slot 15, the off hand 16))",
    );
    client.close();
    await stub.stop();
  });
});

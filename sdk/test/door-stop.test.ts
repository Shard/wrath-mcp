/**
 * A `path_incomplete` at a door the server holds shut (module/PROTOCOL.md,
 * `path_incomplete`): the result carries the door, and its hint names it and
 * says what a player there does, with neither the mesh's "route around" nor
 * the unstuck() pointer, and without opening the stretch that pointer is said
 * once for. Frames are hand-written from module/PROTOCOL.md's tables; names,
 * guids and positions are invented.
 */
import { describe, expect, test } from "bun:test";

import { connect, doorHint, mergeHintText, MOVE_HINTS, type WrathClient } from "../src/client";
import { moveResultDataSchema } from "../src/protocol";
import { frames, loginSequence, selfCreate } from "./fixtures";
import { startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const frame = (seq: number, opcode: string, data: unknown, ts = TS + seq) => ({ seq, opcode, opcodeId: 0x100, ts, data });
const push = (stub: StubServer, f: unknown) => stub.push(JSON.stringify(f));
const UNSTUCK = 'With no way out, unstuck() is the game\'s "I\'m stuck".';

const DOOR_GUID = "17370386827624500";
const door = { guid: DOOR_GUID, entry: 40123, x: -101.4, y: -207.4, z: 14.4 };
const reachedPos = { x: -100.1, y: -205.4, z: 14.7 };
const pos = { x: -100.4, y: -196.8, z: 14.6, o: 0 };
const target = { x: -99.7, y: -220.0, z: 14.2 };

// The wording the operator reads: with the door's name when the client has it, and without.
const NAMED =
  "a closed door, Sluice Gate (entry 40123), at (-101.4, -207.4, z 14.4) stands across the route to (-99.7, -220.0); " +
  `the walk stops short of it at reachedPos (-100.1, -205.4, z 14.7). Open it with interact("${DOOR_GUID}"), or find what opens it.`;
const UNNAMED =
  "a closed door, entry 40123, at (-101.4, -207.4, z 14.4) stands across the route to (-99.7, -220.0); " +
  `the walk stops short of it at reachedPos (-100.1, -205.4, z 14.7). Open it with interact("${DOOR_GUID}"), or find what opens it.`;

const moveResult = (seq: number, moveId: number, status: string, extra: Record<string, unknown> = {}) =>
  frame(seq, "WB_MOVE_RESULT", { moveId, status, pos, ...extra });
const doorCreate = frame(20, "SMSG_UPDATE_OBJECT", {
  blocks: 1,
  objects: [{ update: "create", guid: DOOR_GUID, objectType: "gameObject", pos: { x: door.x, y: door.y, z: door.z, o: 1.7 }, fields: { entry: door.entry, goType: 0 } }],
});
const doorQuery = frame(21, "SMSG_GAMEOBJECT_QUERY_RESPONSE", { entry: door.entry, found: true, name: "Sluice Gate", type: 0, displayId: 411, castBarCaption: "" });

async function inWorld(stub: StubServer, lastSeq: number): Promise<WrathClient> {
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  await client.createSession({ character: "Fenwick" });
  await client.events.waitFor((e) => e.seq === lastSeq, { timeout: 2000 });
  return client;
}
async function untilAction(stub: StubServer, action: string, count = 1): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (stub.actions.filter((a) => a.action === action).length >= count) return;
    await Bun.sleep(5);
  }
  throw new Error(`stub never saw action ${action}`);
}

describe("the door hint", () => {
  test("names the door, where the walk stops, and what a player does", () => {
    expect(MOVE_HINTS.path_incomplete!(target, { moveId: 1, status: "path_incomplete", pos, reachedPos, door } as never)).toBe(UNNAMED);
  });

  test("by its name when the client has one", () => {
    expect(doorHint(target, { moveId: 1, status: "path_incomplete", pos, reachedPos, door } as never, "Sluice Gate")).toBe(NAMED);
  });

  test("fits the harness block's 320 characters with world-sized coordinates, a long name and a full guid", () => {
    const far = { guid: "17370386827624595", entry: 190765, x: -11161.35, y: -10950.25, z: -1261.5 };
    const h = doorHint(
      { x: -11200.5, y: -10950.5, z: 1140.5 },
      { moveId: 1, status: "path_incomplete", pos, reachedPos: { x: -11210.5, y: -10960.25, z: -1261.5 }, door: far } as never,
      "Sluice Gate Of The Lower Deeps",
    );
    expect(h.length).toBeLessThanOrEqual(320);
  });

  test("a summoned door-type object is not offered as a door to open; a door of the map still is", () => {
    const summoned = { ...door, createdByGuid: "17370386827624511" };
    const SUMMONED =
      "a closed door, Sluice Gate (entry 40123), at (-101.4, -207.4, z 14.4) stands across the route to (-99.7, -220.0); " +
      "the walk stops short of it at reachedPos (-100.1, -205.4, z 14.7).";
    expect(doorHint(target, { moveId: 1, status: "path_incomplete", pos, reachedPos, door: summoned } as never, "Sluice Gate", "Open it with x.")).toBe(SUMMONED);
    expect(MOVE_HINTS.path_incomplete!(target, { moveId: 1, status: "path_incomplete", pos, reachedPos, door: summoned } as never)).not.toContain("interact");
    expect(doorHint(target, { moveId: 1, status: "path_incomplete", pos, reachedPos, door } as never, "Sluice Gate")).toBe(NAMED);
    expect(moveResultDataSchema.parse({ moveId: 3, status: "path_incomplete", pos, reachedPos, door: summoned }).door).toEqual(summoned);
  });

  test("a merged tally line never puts the unstuck() pointer back onto a door's hint", () => {
    const mesh = `the walkable mesh has no continuous route to (1.0, 2.0). Route around (a road, a ramp, a door) or approach from another side. ${UNSTUCK}`;
    expect(mergeHintText(mesh, NAMED)).toBe(NAMED);
    // A mesh refusal after a door's still takes the pointer only from a line that had it.
    expect(mergeHintText(NAMED, "the walkable mesh has no continuous route to (1.0, 2.0).")).toBe("the walkable mesh has no continuous route to (1.0, 2.0).");
  });

  test("the wire's door parses, its guid canonical, and a result without one has none", () => {
    const parsed = moveResultDataSchema.parse({ moveId: 3, status: "path_incomplete", pos, reachedPos, door: { ...door, guid: DOOR_GUID } });
    expect(parsed.door).toEqual(door);
    expect(moveResultDataSchema.parse({ moveId: 3, status: "path_incomplete", pos, reachedPos }).door).toBeUndefined();
  });
});

describe("a move stopped at a shut door", () => {
  test("moveTo carries the door and the named hint, with no unstuck() pointer; the next mesh refusal still names it", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, doorCreate, doorQuery]) });
    const client = await inWorld(stub, doorQuery.seq);
    const pending = client.moveTo(target);
    await untilAction(stub, "move_to");
    push(stub, moveResult(90, 1, "path_incomplete", { reachedPos, door, pathLength: 9.8 }));
    const r = await pending;
    const hint = NAMED;
    expect(r).toMatchObject({ ok: false, status: "path_incomplete", reachedPos, door, hint });
    expect(r.hint).not.toContain("unstuck()");
    expect(client.drainActionHints()).toMatchObject([{ action: "moveTo", status: "path_incomplete", hint }]);
    // The door opened no stretch: the first refusal of a route the mesh does not have still names the way out.
    const other = client.moveTo({ x: -300, y: -400, z: 14 });
    await untilAction(stub, "move_to", 2);
    push(stub, moveResult(91, 2, "path_incomplete", { reachedPos: { x: -280, y: -390, z: 14 } }));
    expect((await other).hint).toEndWith(UNSTUCK);
    client.close();
    await stub.stop();
  });

  test("moveToAsync's refusal carries the door and the same hint", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    const queued = client.moveToAsync(target);
    await untilAction(stub, "move_to");
    push(stub, moveResult(90, 1, "path_incomplete", { reachedPos, door }));
    const ack = await queued;
    expect(ack).toMatchObject({ ok: false, status: "path_incomplete", moveId: 1, reachedPos, door });
    expect((ack as { hint?: string }).hint).toBe(UNNAMED);
    client.close();
    await stub.stop();
  });
});

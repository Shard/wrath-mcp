/**
 * A swimmer's refusals (module/PROTOCOL.md, WB_MOVE_RESULT `swimming`): the
 * verdict on the character's own move says whether it swims, the result
 * carries it, the land's road, ramp and door advice gives way to the shore
 * for a swimmer, and the character's own movement flags follow its swim
 * flag. Frames are hand-written from module/PROTOCOL.md's tables; the
 * character's name is invented, the positions are the Blackfathom temple
 * pool's and the instance portal's ground on the coast (ids and coordinates
 * only).
 */
import { describe, expect, test } from "bun:test";

import { connect, MOVE_HINTS, type WrathClient } from "../src/client";
import { moveResultDataSchema, parseEventFrame, type GameEvent } from "../src/protocol";
import { StateCache } from "../src/state";
import { frames, loginSequence, SELF_GUID, selfCreate } from "./fixtures";
import { startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const frame = (seq: number, opcode: string, data: unknown, ts = TS + seq) => ({ seq, opcode, opcodeId: 0x100, ts, data });
const push = (stub: StubServer, f: unknown) => stub.push(JSON.stringify(f));

// A temple pool whose surface is at z -17.5, and dry ground past it.
const pos = { x: 4135.2, y: 893.4, z: -19.1, o: 0 };
const target = { x: 4249.0, y: 748.0, z: -24.0 };
const reachedPos = { x: 4138.7, y: 899.5, z: -18.7 };
const SWIM_FLAG = 0x00200000;

// The wording the operator reads.
const SWIMMER_ROUTE =
  "the walkable mesh has no continuous route to (4249.0, 748.0); it ends at reachedPos (4138.7, 899.5, z -18.7), " +
  "5y above the point asked for. You are swimming, and moveTo swims through the water it meets: swim to where the " +
  "shore meets the water and walk on from there, or try another stretch of shore.";
const LAND_ROUTE =
  "the walkable mesh has no continuous route to (4249.0, 748.0); it ends at reachedPos (4138.7, 899.5, z -18.7), " +
  "5y above the point asked for. The module already tried one subdivision. Route around (a road, a ramp, a door) " +
  "or approach from another side.";
const SWIMMER_RECOVER =
  "You are swimming: pick a point in open water, on or under the surface, which moveTo swims to, or one on the shore.";
const LAND_RECOVER = "Pick a point on a road or floor, or where an NPC stands.";

const moveResult = (seq: number, moveId: number, status: string, extra: Record<string, unknown> = {}) =>
  frame(seq, "WB_MOVE_RESULT", { moveId, status, pos, ...extra });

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
const ownFlags = (client: WrathClient) => client.state.self.fields.get("moveFlags")?.value;
const parse = (f: unknown): GameEvent => {
  const parsed = parseEventFrame(JSON.stringify(f));
  if (!parsed.ok) throw new Error(`fixture did not parse: ${parsed.error}`);
  return parsed.event;
};
const replay = (fs: readonly unknown[]) => StateCache.replay(fs.map(parse), { seed: { guid: SELF_GUID, name: "Fenwick" } });
const VEHICLE_GUID = "17365880163140632582";

describe("a swimmer's hints", () => {
  test("path_incomplete names the shore instead of the land's road, ramp and door", () => {
    const d = { moveId: 1, status: "path_incomplete", pos, reachedPos, swimming: true } as never;
    expect(MOVE_HINTS.path_incomplete!(target, d)).toBe(SWIMMER_ROUTE);
  });

  test("on land, or from a module that does not say, the land's wording stands", () => {
    const dry = { moveId: 1, status: "path_incomplete", pos, reachedPos, swimming: false } as never;
    const unsaid = { moveId: 1, status: "path_incomplete", pos, reachedPos } as never;
    expect(MOVE_HINTS.path_incomplete!(target, dry)).toBe(LAND_ROUTE);
    expect(MOVE_HINTS.path_incomplete!(target, unsaid)).toBe(LAND_ROUTE);
  });

  test("a swimmer's door, climb and swim line keep their own hints", () => {
    const door = { guid: "17370000000000000001", entry: 4242, x: 4140, y: 900, z: -18 };
    const shut = { moveId: 1, status: "path_incomplete", pos, reachedPos, swimming: true, door } as never;
    const climb = { moveId: 1, status: "path_incomplete", pos, reachedPos, swimming: true, dz: 3.2 } as never;
    const line = { moveId: 1, status: "path_incomplete", pos, reachedPos, swimming: true, swim: true } as never;
    expect(MOVE_HINTS.path_incomplete!(target, shut)).toStartWith("a closed door");
    expect(MOVE_HINTS.path_incomplete!(target, climb)).not.toContain("You are swimming");
    expect(MOVE_HINTS.path_incomplete!(target, line)).toStartWith("the straight swim line");
  });

  test("target_off_mesh points a swimmer at open water or the shore, in each of its forms", () => {
    const asked = "(4249.0, 748.0, z -24.0) is not on walkable ground";
    const base = { moveId: 1, status: "target_off_mesh", pos, swimming: true };
    expect(MOVE_HINTS.target_off_mesh!(target, base as never)).toBe(`${asked}. ${SWIMMER_RECOVER}`);
    expect(MOVE_HINTS.target_off_mesh!(target, { ...base, nearest: null } as never)).toBe(
      `${asked}, and nothing walkable lies within 20y of it. ${SWIMMER_RECOVER}`,
    );
    expect(MOVE_HINTS.target_off_mesh!(target, { ...base, nearest: { x: 4260, y: 748, z: -20 } } as never)).toBe(
      `${asked}; the nearest walkable ground within 20y is (4260.0, 748.0, z -20.0), 11y away and 4y above the point ` +
        `asked for. ${SWIMMER_RECOVER}`,
    );
    expect(MOVE_HINTS.target_off_mesh!(target, { ...base, nearest: { x: 4249, y: 748, z: -20 } } as never)).toBe(
      `${asked}; walkable ground at this x,y is at z -20.0, 4y above the point asked for. Move to that z. ${SWIMMER_RECOVER}`,
    );
    const dry = { moveId: 1, status: "target_off_mesh", pos, swimming: false, nearest: null } as never;
    expect(MOVE_HINTS.target_off_mesh!(target, dry)).toBe(
      `${asked}, and nothing walkable lies within 20y of it. ${LAND_RECOVER}`,
    );
  });

  test("fits the harness block's 320 characters at world-sized coordinates", () => {
    const far = { x: -11200.5, y: -10950.5, z: -1140.5 };
    const d = {
      moveId: 1,
      status: "path_incomplete",
      pos,
      reachedPos: { x: -11210.5, y: -10960.25, z: -1261.5 },
      swimming: true,
    } as never;
    expect(MOVE_HINTS.path_incomplete!(far, d).length).toBeLessThanOrEqual(320);
    const n = { moveId: 1, status: "target_off_mesh", pos, swimming: true, nearest: { x: -11210.5, y: -10960.25, z: -1261.5 } };
    expect(MOVE_HINTS.target_off_mesh!(far, n as never).length).toBeLessThanOrEqual(320);
  });

  test("the wire's swimming parses, and a result without it has none", () => {
    expect(moveResultDataSchema.parse({ moveId: 3, status: "arrived", pos, swimming: true }).swimming).toBe(true);
    expect(moveResultDataSchema.parse({ moveId: 3, status: "arrived", pos }).swimming).toBeUndefined();
  });
});

describe("a swimmer's moves", () => {
  test("moveTo's refusal says the character swims, with the swimmer's hint, and its own flags carry the swim flag", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    expect(ownFlags(client)).toBe(0);
    const pending = client.moveTo(target);
    await untilAction(stub, "move_to");
    push(stub, moveResult(90, 1, "path_incomplete", { reachedPos, swimming: true }));
    const r = await pending;
    expect(r).toMatchObject({ ok: false, status: "path_incomplete", swimming: true });
    expect(r.hint).toStartWith(SWIMMER_ROUTE);
    expect(ownFlags(client)).toBe(SWIM_FLAG);
    client.close();
    await stub.stop();
  });

  test("an arrival on dry ground says nothing of swimming, and clears the flag", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    const first = client.moveTo(target);
    await untilAction(stub, "move_to");
    push(stub, moveResult(90, 1, "path_incomplete", { reachedPos, swimming: true }));
    await first;
    const ashore = { x: 4120.8, y: 898.4, z: -7.0 };
    const second = client.moveTo(ashore);
    await untilAction(stub, "move_to", 2);
    push(stub, frame(91, "WB_MOVE_RESULT", { moveId: 2, status: "arrived", pos: { ...ashore, o: 1 }, pathLength: 21, swimming: false }));
    const r = await second;
    expect(r).toMatchObject({ ok: true, status: "arrived" });
    expect(r).not.toHaveProperty("swimming");
    expect(ownFlags(client)).toBe(0);
    client.close();
    await stub.stop();
  });

  test("a jump's landing in deep water sets the swim flag, and one on ground clears it", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    push(stub, frame(90, "WB_SELF_MOVE", { opcode: "MSG_MOVE_START_SWIM", cause: "jump", pos, fromZ: -15 }));
    await client.events.waitFor((e) => e.seq === 90, { timeout: 2000 });
    expect(ownFlags(client)).toBe(SWIM_FLAG);
    push(stub, frame(91, "WB_SELF_MOVE", { opcode: "MSG_MOVE_FALL_LAND", cause: "jump", pos: { ...pos, z: -7 }, fromZ: -7 }));
    await client.events.waitFor((e) => e.seq === 91, { timeout: 2000 });
    expect(ownFlags(client)).toBe(0);
    client.close();
    await stub.stop();
  });

  test("a far port, a release to a graveyard on another map, clears the swim flag", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    push(stub, frame(90, "WB_SELF_MOVE", { opcode: "MSG_MOVE_START_SWIM", cause: "jump", pos, fromZ: -15 }));
    push(stub, frame(91, "SMSG_NEW_WORLD", { map: 1, x: 4291.3, y: 97.0, z: 43.1, o: 0 }));
    await client.events.waitFor((e) => e.seq === 91, { timeout: 2000 });
    expect(ownFlags(client)).toBe(0);
    client.close();
    await stub.stop();
  });

  test("another unit's move leaves the character's own flags alone", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    push(stub, moveResult(90, 7, "arrived", { mover: "17370000000000000042" }));
    await client.events.waitFor((e) => e.seq === 90, { timeout: 2000 });
    expect(ownFlags(client)).toBe(0);
    client.close();
    await stub.stop();
  });

  test("moveToAsync's refusal carries swimming and the swimmer's hint", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    const queued = client.moveToAsync(target);
    await untilAction(stub, "move_to");
    push(stub, moveResult(90, 1, "target_off_mesh", { nearest: null, swimming: true }));
    const ack = await queued;
    expect(ack).toMatchObject({ ok: false, status: "target_off_mesh", moveId: 1, swimming: true });
    expect((ack as { hint?: string }).hint).toEndWith(SWIMMER_RECOVER);
    client.close();
    await stub.stop();
  });
});

describe("the character's own movement flags", () => {
  const startSwim = frame(30, "WB_SELF_MOVE", { opcode: "MSG_MOVE_START_SWIM", cause: "jump", pos, fromZ: -15 });

  test("a same-map port takes the flags the server's teleport ack carries", () => {
    const ack = frame(31, "MSG_MOVE_TELEPORT_ACK", { guid: SELF_GUID, flags: 0x400, pos: { x: 4291.3, y: 97.0, z: 43.1, o: 0 } });
    const flags = (fs: readonly unknown[]) => replay(fs).self.fields.get("moveFlags")?.value;
    expect(flags([selfCreate, startSwim])).toBe(SWIM_FLAG);
    expect(flags([selfCreate, startSwim, ack])).toBe(0x400);
  });

  test("a walk of the vehicle the character rides leaves the character's own flags alone", () => {
    const board = frame(20, "SMSG_MONSTER_MOVE_TRANSPORT", {
      guid: SELF_GUID,
      transportGuid: VEHICLE_GUID,
      seat: 0,
      pos: { x: 0, y: -1.5, z: 0.4 },
      destination: { x: 0, y: 0, z: 0 },
      durationMs: 300,
    });
    const rode = frame(31, "WB_MOVE_RESULT", { moveId: 4, status: "arrived", pos, mover: VEHICLE_GUID, swimming: true });
    const state = replay([selfCreate, board, rode]);
    expect(state.self.vehicle?.value.guid).toBe(VEHICLE_GUID);
    expect(state.self.fields.get("moveFlags")?.value).toBe(0);
  });

  test("before a create block has seeded them, a verdict or a far port sets none", () => {
    const verdict = frame(30, "WB_MOVE_RESULT", { moveId: 1, status: "path_incomplete", pos, swimming: true });
    const port = frame(31, "SMSG_NEW_WORLD", { map: 1, x: 1, y: 2, z: 3, o: 0 });
    expect(replay([verdict, port]).self.fields.get("moveFlags")).toBeUndefined();
  });
});

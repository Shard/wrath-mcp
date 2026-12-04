/**
 * Swimming under the surface (module/PROTOCOL.md, move_to "Swimming"): a
 * swim the module refuses at planning carries `swim`, and its hint says what
 * a swimmer there does, with neither the flight note nor the unstuck()
 * pointer; a flight that ended in the water leaves the character swimming,
 * not airborne, so it can dismount and walk; a swimmer's jump points at a
 * move up; and a ledge the SDK took with force that meets another refusal is
 * told in that refusal's own words. Frames are hand-written from
 * module/PROTOCOL.md's tables; names and positions are invented.
 */
import { describe, expect, test } from "bun:test";

import { connect, MOVE_HINTS, swimLineHint, swimRouteHint, type WrathClient } from "../src/client";
import { moveResultDataSchema } from "../src/protocol";
import { frames, loginSequence, SELF_GUID, selfCreate } from "./fixtures";
import { startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const frame = (seq: number, opcode: string, data: unknown, ts = TS + seq) => ({ seq, opcode, opcodeId: 0x100, ts, data });
const push = (stub: StubServer, f: unknown) => stub.push(JSON.stringify(f));

// A lake whose surface is at z 20, with a way in at its bottom.
const pos = { x: 600.5, y: 6900.5, z: 18.4, o: 0 };
const target = { x: 606.0, y: 6916.0, z: -48.5 };
const reachedPos = { x: 605.2, y: 6913.8, z: -31.5 };

// The wording the operator reads.
const LINE =
  "the straight swim line to (606.0, 6916.0, z -48.5) runs into rock, a wall or the bed, or out of the water; it is " +
  "clear as far as reachedPos (605.2, 6913.8, z -31.5). Swim round it in straight legs through open water, one moveTo " +
  "each. Under the surface the breath bar runs (state.self.mirrorTimers).";
const ROUTE =
  "(606.0, 6916.0, z -48.5) is reached by swimming, and no route reaches the water's surface between you and it " +
  "(target_off_mesh). Swim to it in straight lines from water you are in, or get to the surface above it first.";

const moveResult = (seq: number, moveId: number, status: string, extra: Record<string, unknown> = {}) =>
  frame(seq, "WB_MOVE_RESULT", { moveId, status, pos, ...extra });
const flightState = (seq: number, canFly: boolean, airborne: boolean) => frame(seq, "WB_FLIGHT_STATE", { canFly, airborne });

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

describe("the swim hints", () => {
  test("a line that is not clear names how far it is, and what a swimmer does", () => {
    const d = { moveId: 1, status: "path_incomplete", pos, reachedPos, swim: true } as never;
    expect(swimLineHint(target, d)).toBe(LINE);
    expect(MOVE_HINTS.path_incomplete!(target, d)).toBe(LINE);
  });

  test("a route between the surfaces that failed says a swim reaches the point", () => {
    expect(swimRouteHint(target, "target_off_mesh")).toBe(ROUTE);
  });

  test("both fit the harness block's 320 characters at world-sized coordinates", () => {
    const far = { x: -11200.5, y: -10950.5, z: -1140.5 };
    const d = { moveId: 1, status: "path_incomplete", pos, reachedPos: { x: -11210.5, y: -10960.25, z: -1261.5 }, swim: true } as never;
    expect(swimLineHint(far, d).length).toBeLessThanOrEqual(320);
    expect(swimRouteHint(far, "path_incomplete").length).toBeLessThanOrEqual(320);
  });

  test("the wire's swim parses, and a result without it has none", () => {
    expect(moveResultDataSchema.parse({ moveId: 3, status: "path_incomplete", pos, reachedPos, swim: true }).swim).toBe(true);
    expect(moveResultDataSchema.parse({ moveId: 3, status: "path_incomplete", pos, reachedPos }).swim).toBeUndefined();
  });
});

describe("a swim refused at planning", () => {
  test("moveTo carries swim and the line's hint, with neither the flight note nor the unstuck() pointer", async () => {
    // A character that can fly still gets the swim's hint alone.
    const fly = flightState(20, true, false);
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, fly]) });
    const client = await inWorld(stub, fly.seq);
    const pending = client.moveTo(target);
    await untilAction(stub, "move_to");
    push(stub, moveResult(90, 1, "path_incomplete", { reachedPos, swim: true }));
    const r = await pending;
    expect(r).toMatchObject({ ok: false, status: "path_incomplete", reachedPos, swim: true, hint: LINE });
    expect(r.hint).not.toContain("unstuck()");
    expect(r.hint).not.toContain("fly: true");
    expect(client.drainActionHints()).toMatchObject([{ action: "moveTo", status: "path_incomplete", hint: LINE }]);
    client.close();
    await stub.stop();
  });

  test("a failed route between the surfaces keeps the mesh's status, told as a swim", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    const pending = client.moveTo(target);
    await untilAction(stub, "move_to");
    push(stub, moveResult(90, 1, "target_off_mesh", { nearest: null, swim: true }));
    const r = await pending;
    expect(r).toMatchObject({ ok: false, status: "target_off_mesh", swim: true, hint: ROUTE });
    client.close();
    await stub.stop();
  });

  test("moveToAsync's refusal carries the same hint", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    const queued = client.moveToAsync(target);
    await untilAction(stub, "move_to");
    push(stub, moveResult(90, 1, "path_incomplete", { reachedPos, swim: true }));
    const ack = await queued;
    expect(ack).toMatchObject({ ok: false, status: "path_incomplete", moveId: 1, reachedPos });
    expect((ack as { hint?: string }).hint).toBe(LINE);
    client.close();
    await stub.stop();
  });

  test("a walk that dove and arrived is an ordinary arrival", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    const pending = client.moveTo(target);
    await untilAction(stub, "move_to");
    push(stub, frame(90, "WB_MOVE_RESULT", { moveId: 1, status: "arrived", pos: { ...target, o: 1 }, pathLength: 70.2 }));
    const r = await pending;
    expect(r).toMatchObject({ ok: true, status: "arrived", position: { ...target, o: 1 } });
    expect(r).not.toHaveProperty("swim");
    client.close();
    await stub.stop();
  });
});

describe("a flight that ended in the water", () => {
  test("leaves the character swimming, not airborne: dismount is sent", async () => {
    // The module served airborne while the flight was in the air, then
    // cleared it when the flight entered the water (PlaceFlyer).
    const mounted = frame(19, "SMSG_UPDATE_OBJECT", {
      blocks: 1,
      objects: [{ update: "values", guid: SELF_GUID, fields: { unitFlags: 0x08000000 } }],
    });
    const up = flightState(20, true, true);
    const down = flightState(21, true, false);
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, mounted, up, down]) });
    const client = await inWorld(stub, down.seq);
    expect(client.state.self.airborne?.value).toBe(false);
    // No update clears the mount here (the stub has no server): the
    // dismount was sent and goes unconfirmed, where airborne refused it.
    expect(await client.dismount({ timeout: 50 })).toMatchObject({ ok: false, status: "unconfirmed" });
    expect(stub.actions.find((a) => a.action === "raw")).toMatchObject({ opcode: "CMSG_CANCEL_MOUNT_AURA" });
    client.close();
    await stub.stop();
  });

  test("while still airborne, dismount is refused as before", async () => {
    const up = flightState(20, true, true);
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate, up]) });
    const client = await inWorld(stub, up.seq);
    expect(await client.dismount()).toMatchObject({ ok: false, status: "airborne" });
    client.close();
    await stub.stop();
  });
});

describe("a swimmer's jump", () => {
  test("is refused with the way up: a move to a point above", async () => {
    const stub = startStub({
      onConnect: () => frames(loginSequence),
      failAction: (action) =>
        action === "jump"
          ? new Response(JSON.stringify({ ok: false, error: "swimming" }), { status: 409, headers: { "content-type": "application/json" } })
          : undefined,
    });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });
    const r = await client.jump();
    expect(r).toEqual({
      ok: false,
      status: "swimming",
      hint:
        "you are swimming, and a swimmer's jump key swims up: moveTo a point above you in the water, or on the shore, " +
        "to rise. Nothing was sent.",
    });
    client.close();
    await stub.stop();
  });
});

describe("a ledge taken with force that meets another refusal", () => {
  const dropAt = (seq: number, moveId: number, dz: number, extra: Record<string, unknown> = {}) =>
    frame(seq, "WB_MOVE_RESULT", {
      moveId,
      status: "drop",
      pos,
      reachedPos: { x: 9.2, y: 19.5, z: 0.7 },
      dz,
      target: { x: 10, y: 20, z: -6.9 },
      ...extra,
    });

  test("a climb after it is told as the climb, offering no force and claiming no drop", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    const pending = client.moveTo({ x: 10, y: 20, z: -6.9 }, { timeout: 2000 });
    await untilAction(stub, "move_to");
    push(stub, dropAt(90, 1, -7.6));
    // The SDK judged the fall safe and re-issued with force; the forced walk met a climb.
    await untilAction(stub, "move_to", 2);
    expect(stub.actions.filter((a) => a.action === "move_to")[1]).toMatchObject({ force: true });
    push(stub, dropAt(91, 2, 3.4, { reachedPos: { x: 12.0, y: 21.0, z: -6.9 } }));
    const r = await pending;
    expect(r).toMatchObject({ ok: false, status: "drop", dz: 3.4 });
    expect(r.hint).toContain("the route climbs a 3.4-yard step at (12.0, 21.0) that cannot be walked up");
    expect(r.hint).toContain("force does not apply to climbs");
    expect(r.hint).not.toContain("{ force: true }");
    expect(r.hint).not.toContain("took the");
    client.close();
    await stub.stop();
  });

  test("a foot under the ground after it is told as that, with no note of a drop taken", async () => {
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await inWorld(stub, selfCreate.seq);
    const pending = client.moveTo({ x: 10, y: 20, z: -6.9 }, { timeout: 2000 });
    await untilAction(stub, "move_to");
    push(stub, dropAt(90, 1, -7.6));
    await untilAction(stub, "move_to", 2);
    push(stub, dropAt(91, 2, -9.0, { surfaceZ: -3.0 }));
    const r = await pending;
    expect(r).toMatchObject({ ok: false, status: "drop", surfaceZ: -3.0 });
    expect(r.hint).toContain("force does not apply.");
    expect(r.hint).not.toContain("{ force: true }");
    expect(r.hint).not.toContain("took the");
    client.close();
    await stub.stop();
  });
});

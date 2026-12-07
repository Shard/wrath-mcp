/**
 * A move's `too_far` hint names no distance to a point the caller's own
 * object put on another map (a `WorldPosition`, such as another character's
 * `state.self.position.value`): the module measures the request against
 * where the character stands on its own map, and a distance between a point
 * inside an instance and one outside it means nothing. A point with no map,
 * or on the character's own map, keeps the distance. Frames are hand-written
 * from module/PROTOCOL.md's tables.
 */
import { describe, expect, test } from "bun:test";

import { connect, type WrathClient } from "../src/client";
import { frames, loginSequence, selfCreate } from "./fixtures";
import { startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const frame = (seq: number, opcode: string, data: unknown) => ({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
const push = (stub: StubServer, f: unknown) => stub.push(JSON.stringify(f));
const tooFar = (moveId: number) =>
  frame(40 + moveId, "WB_MOVE_RESULT", { moveId, status: "too_far", pos: { x: -1234.5, y: 987.25, z: 42.1, o: 0 } });

const REACH =
  "one move (moveTo or moveToAsync alike) covers ~250y, but an awaited moveTo in a snippet only ~200y, " +
  "what its 30s allow at run speed. Walk to an intermediate point; walk farther from a routine or with moveToAsync.";

async function inWorld(stub: StubServer): Promise<WrathClient> {
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  await client.createSession({ character: "Fenwick" });
  await client.events.waitFor((e) => e.opcode === "SMSG_UPDATE_OBJECT" && e.seq === selfCreate.seq, { timeout: 2000 });
  return client;
}

function refusingStub(): StubServer {
  const box: { stub?: StubServer } = {};
  const stub = startStub({
    onConnect: () => frames([...loginSequence, selfCreate]),
    moveToAck: (id) => {
      push(box.stub!, tooFar(id));
      return {};
    },
  });
  box.stub = stub;
  return stub;
}

describe("too_far to a point on another map", () => {
  test("moveToAsync and moveTo name no distance, and nothing but x, y, z is sent", async () => {
    const stub = refusingStub();
    const client = await inWorld(stub);
    expect(client.state.self.position?.value.map).toBe(0);
    const elsewhere = { map: 47, x: 1943, y: 1544.6, z: 80, o: 0 };
    const a = await client.moveToAsync(elsewhere);
    expect(a).toMatchObject({ ok: false, status: "too_far", hint: `(1943.0, 1544.6): ${REACH}` });
    const m = await client.moveTo(elsewhere);
    expect(m).toMatchObject({ ok: false, status: "too_far" });
    if (m.ok) throw new Error("unreachable");
    expect(m.hint).toStartWith(`(1943.0, 1544.6): ${REACH}`);
    for (const sent of stub.actions.filter((x) => x.action === "move_to")) expect(sent).not.toHaveProperty("map");
    client.close();
    await stub.stop();
  });

  test("a point on the character's own map, or with no map, keeps the distance", async () => {
    const stub = refusingStub();
    const client = await inWorld(stub);
    const here = { map: 0, x: -4234.5, y: 987.25, z: 42, o: 0 };
    const same = await client.moveToAsync(here);
    expect(same.hint).toBe(`(-4234.5, 987.3) is 3000y from where you stand, in a straight line; ${REACH}`);
    const bare = await client.moveToAsync({ x: -4234.5, y: 987.25, z: 42 });
    expect(bare.hint).toBe(`(-4234.5, 987.3) is 3000y from where you stand, in a straight line; ${REACH}`);
    client.close();
    await stub.stop();
  });
});

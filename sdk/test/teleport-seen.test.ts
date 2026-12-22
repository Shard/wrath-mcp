/**
 * `MSG_MOVE_TELEPORT`: what a client is sent when another unit is moved
 * within the map (a blink, a port). In the open world, for a player and for
 * a creature on its way somewhere, and never for our own character.
 * Ids and points are invented.
 */
import { describe, expect, test } from "bun:test";

import { parseEventFrame, type GameEvent } from "../src/protocol";
import { StateCache } from "../src/state";
import { loginSequence, SELF_GUID, selfCreate } from "./fixtures";

const OTHER = "7001";
let seq = 100;
const frame = (opcode: string, data: unknown) => ({ seq: ++seq, opcode, opcodeId: 0x100, ts: Date.now(), data });
const events = (fs: readonly unknown[]): GameEvent[] =>
  fs.map((f) => {
    const parsed = parseEventFrame(JSON.stringify(f));
    if (!parsed.ok) throw new Error(`fixture did not parse: ${parsed.error}`);
    return parsed.event;
  });
const world = (fs: readonly unknown[]) => StateCache.replay(events([...loginSequence, selfCreate, ...fs]), { seed: { guid: SELF_GUID, name: "Fenwick" } });
const create = (objectType: string) =>
  frame("SMSG_UPDATE_OBJECT", { blocks: 1, objects: [{ update: "create", guid: OTHER, objectType, pos: { x: -1230, y: 987, z: 42, o: 0 }, fields: { health: 50, maxHealth: 50 } }] });
const teleport = (guid: string) => frame("MSG_MOVE_TELEPORT", { guid, flags: 0, pos: { x: -1210, y: 990, z: 44, o: 1 } });
const other = (c: StateCache) => c.units().find((u) => u.guid === OTHER)!;

describe("another unit teleported within the map", () => {
  test("a player and a creature are where they landed, with no step taken", () => {
    for (const type of ["player", "unit"]) {
      const cache = world([create(type)]);
      expect(other(cache)).toMatchObject({ x: -1230, y: 987 });
      cache.apply(events([teleport(OTHER)])[0]!);
      expect([type, other(cache).x, other(cache).y, other(cache).z]).toEqual([type, -1210, 990, 44]);
    }
  });

  test("it ends the walk a creature was on, and the next walk takes over from it", () => {
    const walk = (x: number) => frame("SMSG_MONSTER_MOVE", { guid: OTHER, pos: { x, y: 987, z: 42 }, destination: { x: x - 60, y: 987, z: 42 }, durationMs: 60_000, stopped: false });
    const cache = world([create("unit"), walk(-1230), teleport(OTHER)]);
    expect(other(cache)).toMatchObject({ x: -1210, y: 990, z: 44 });
    cache.apply(events([walk(-1100)])[0]!);
    expect(other(cache).x!).toBeCloseTo(-1100, 0);
  });

  test("our own character's position is not moved by it", () => {
    const cache = world([]);
    const before = cache.self.position!.value;
    cache.apply(events([teleport(SELF_GUID)])[0]!);
    expect(cache.self.position!.value).toEqual(before);
    // What does move it.
    cache.apply(events([frame("MSG_MOVE_TELEPORT_ACK", { guid: SELF_GUID, flags: 0, pos: { x: -1210, y: 990, z: 44, o: 1 } })])[0]!);
    expect(cache.self.position!.value).toMatchObject({ x: -1210, y: 990, z: 44 });
  });
});

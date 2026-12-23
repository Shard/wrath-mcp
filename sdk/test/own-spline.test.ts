/**
 * Our own character carried by the server: a fear, a Polymorph's wander, a
 * charge. The server sends the character its own `SMSG_MONSTER_MOVE`, a
 * client draws itself along it, and nothing else says where it went, so
 * `state.self.position` is read from it (`StateCache.selfPositionAt`).
 *
 * Frames are the shapes module/PROTOCOL.md gives, in the order the core sends
 * them for a fear (`Unit::SetFeared`, `FleeingMovementGenerator`): control
 * withheld, a spline per leg with a pause between, a stop when the fear ends
 * mid-leg, control granted. Every coordinate is invented.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { parseEventFrame } from "../src/protocol";
import type { StreamEvent } from "../src/events";
import { StateCache } from "../src/state";

const ME = "7";
const T = 1_800_000_000_000;
const HOME = { map: 1, x: 100, y: 200, z: 10, o: 1.5 };

afterEach(() => setSystemTime());

function rig() {
  const cache = new StateCache({ seed: { guid: ME, name: "Fenwick" } });
  let seq = 0;
  const feed = (ts: number, opcode: string, opcodeId: number, data: unknown): void => {
    setSystemTime(T + ts);
    const parsed = parseEventFrame(JSON.stringify({ seq: ++seq, opcode, opcodeId, ts: T + ts, data }));
    if (!parsed.ok) throw new Error(parsed.error);
    const e: StreamEvent = parsed.event;
    if ("schemaError" in e && e.schemaError !== undefined) throw new Error(`${opcode}: ${String(e.schemaError)}`);
    cache.apply(e);
  };
  const pt = ([x, y, z]: readonly [number, number, number]) => ({ x, y, z });
  type P = readonly [number, number, number];
  feed(0, "SMSG_LOGIN_VERIFY_WORLD", 0x236, HOME);
  return {
    cache,
    feed,
    spline: (ts: number, from: P, to: P, durationMs: number, extra = {}) =>
      feed(ts, "SMSG_MONSTER_MOVE", 0x0dd, { guid: ME, pos: pt(from), destination: pt(to), durationMs, ...extra }),
    stop: (ts: number, at: P) => feed(ts, "SMSG_MONSTER_MOVE", 0x0dd, { guid: ME, pos: pt(at), stopped: true }),
    control: (ts: number, allowMove: boolean) => feed(ts, "SMSG_CLIENT_CONTROL_UPDATE", 0x159, { guid: ME, allowMove }),
    flags: (ts: number, unitFlags: number) =>
      feed(ts, "SMSG_UPDATE_OBJECT", 0x0a9, { blocks: 1, objects: [{ update: "values", guid: ME, fields: { unitFlags } }] }),
    result: (ts: number, status: string, at: P, o = 0) => feed(ts, "WB_MOVE_RESULT", 0xff01, { moveId: 1, status, pos: { ...pt(at), o } }),
    /** `[x, y, z]` as the cache reads at `ts`. */
    at: (ts: number) => {
      setSystemTime(T + ts);
      const p = cache.self.position!.value;
      return [p.x, p.y, p.z].map((v) => Math.round(v * 1000) / 1000);
    },
  };
}

describe("own position on a server spline", () => {
  test("a fear carries it along each leg, holds it between them, and leaves it at the last one's end", () => {
    const r = rig();
    r.control(1000, false);
    r.spline(1100, [100, 200, 10], [110, 200, 12], 1000);
    expect(r.at(1100)).toEqual([100, 200, 10]);
    expect(r.at(1600)).toEqual([105, 200, 11]);
    expect(r.at(2100)).toEqual([110, 200, 12]);
    expect(r.at(2900)).toEqual([110, 200, 12]);
    r.spline(3000, [110, 200, 12], [110, 220, 12], 2000);
    expect(r.at(4000)).toEqual([110, 210, 12]);
    // The last leg ran out before the fear did: no stop is sent.
    r.control(6000, true);
    expect(r.at(6000)).toEqual([110, 220, 12]);
    expect(r.at(60_000)).toEqual([110, 220, 12]);
    expect(r.cache.self.position?.seq).toBe(4);
    expect(r.cache.self.control?.value.allowMove).toBe(true);
  });

  test("a stop mid-leg wins, and nothing moves after it", () => {
    const r = rig();
    r.spline(1000, [100, 200, 10], [120, 200, 10], 2000);
    r.stop(1500, [104.8, 200.3, 10.1]);
    expect(r.at(1500)).toEqual([104.8, 200.3, 10.1]);
    expect(r.at(9000)).toEqual([104.8, 200.3, 10.1]);
  });

  test("it faces the way it is carried, and keeps that facing after", () => {
    const r = rig();
    r.spline(1000, [100, 200, 10], [100, 190, 10], 1000);
    expect(r.cache.self.position?.value.o).toBeCloseTo(1.5 * Math.PI, 5);
    r.stop(1500, [100, 195, 10]);
    expect(r.cache.self.position?.value.o).toBeCloseTo(1.5 * Math.PI, 5);
    // A spline to where it stands (`Unit::StopMovingOnCurrentPos`) turns nobody.
    r.spline(3000, [100, 195, 10], [100, 195, 10], 1);
    expect(r.at(4000)).toEqual([100, 195, 10]);
    expect(r.cache.self.position?.value.o).toBeCloseTo(1.5 * Math.PI, 5);
  });

  test("a move_to refused mid-leg reports the server's point, and the leg goes on from it", () => {
    const r = rig();
    r.control(900, false);
    r.spline(1000, [100, 200, 10], [120, 200, 10], 2000);
    // The path bends: half way in time the server has it 2y off the straight line.
    r.result(2000, "no_control", [110, 202, 10]);
    expect(r.at(2000)).toEqual([110, 202, 10]);
    expect(r.at(2500)).toEqual([115, 201, 10]);
    expect(r.at(3000)).toEqual([120, 200, 10]);
    expect(r.at(5000)).toEqual([120, 200, 10]);
  });

  test("a walk's own progress moves nothing while the server carries the character; its next move does", () => {
    const r = rig();
    r.spline(1000, [100, 200, 10], [120, 200, 10], 1000);
    r.feed(1500, "WB_MOVE_PROGRESS", 0xff02, { moveId: 1, pos: { x: 99, y: 190, z: 10, o: 0 } });
    expect(r.at(1500)).toEqual([110, 200, 10]);
    expect(r.at(2000)).toEqual([120, 200, 10]);
    r.feed(3000, "WB_MOVE_PROGRESS", 0xff02, { moveId: 2, pos: { x: 121, y: 203, z: 10, o: 0.4 } });
    expect(r.cache.self.position).toEqual({ value: { map: 1, x: 121, y: 203, z: 10, o: 0.4 }, seq: 4, ts: T + 3000 });
    expect(r.at(9000)).toEqual([121, 203, 10]);
  });

  test("a teleport, a new map and a landing take it off the spline", () => {
    const far = { x: 500, y: 600, z: 20, o: 2 };
    for (const [opcode, id, data] of [
      ["MSG_MOVE_TELEPORT_ACK", 0x0c7, { guid: ME, flags: 0, time: 0, pos: far }],
      ["SMSG_NEW_WORLD", 0x03e, { map: 1, ...far }],
      ["WB_SELF_MOVE", 0xff09, { opcode: "MSG_MOVE_FALL_LAND", cause: "knockback", pos: far, fromZ: 25 }],
    ] as const) {
      const r = rig();
      r.spline(1000, [100, 200, 10], [120, 200, 10], 2000);
      r.feed(1500, opcode, id, data);
      expect(r.at(1500)).toEqual([500, 600, 20]);
      expect(r.at(9000)).toEqual([500, 600, 20]);
    }
  });

  test("a spline onto a vehicle seat leaves it where it had got to; the exit's is followed", () => {
    const r = rig();
    r.spline(1000, [100, 200, 10], [120, 200, 10], 2000);
    r.feed(2000, "SMSG_MONSTER_MOVE_TRANSPORT", 0x2ae, {
      guid: ME, transportGuid: "99", seat: 0, pos: { x: 1, y: 0, z: 0 }, destination: { x: 0, y: 0, z: 1 }, durationMs: 500,
    });
    expect(r.at(9000)).toEqual([110, 200, 10]);
    expect(r.cache.self.vehicle?.value.guid).toBe("99");
    r.spline(10_000, [300, 300, 12], [304, 300, 10], 400, { transportExit: true });
    expect(r.at(10_200)).toEqual([302, 300, 11]);
    expect(r.at(11_000)).toEqual([304, 300, 10]);
    expect(r.cache.self.vehicle).toBeUndefined();
  });

  test("a flight still reads its take-off point until it lands, whether or not a reply announced it", () => {
    const r = rig();
    r.spline(1000, [100, 200, 10], [4000, 200, 90], 120_000);
    r.flags(1100, 0x0010_0008);
    expect(r.cache.self.position?.value).toEqual({ ...HOME, inFlight: true });
    expect(r.at(60_000)).toEqual([100, 200, 10]);
    r.flags(121_000, 0x8);
    expect(r.at(121_000)).toEqual([4000, 200, 90]);
    expect(r.cache.self.position?.value.inFlight).toBeUndefined();
  });

  test("between a flight's spline and its flag the take-off point stands; a missed flight spline costs no later fear", () => {
    const r = rig();
    r.feed(1000, "SMSG_ACTIVATETAXIREPLY", 0x1ae, { reply: 0, ok: true });
    r.spline(1010, [100, 200, 10], [4000, 200, 90], 120_000);
    setSystemTime(T + 1110);
    expect(r.cache.self.position).toEqual({ value: HOME, seq: 1, ts: T });
    r.flags(1150, 0x0010_0008);
    expect(r.cache.self.position?.value).toEqual({ ...HOME, inFlight: true });
    expect(r.cache.self.taxiEta?.value.landsAt).toBe(T + 121_010);

    const missed = rig();
    missed.feed(1000, "SMSG_ACTIVATETAXIREPLY", 0x1ae, { reply: 0, ok: true });
    missed.flags(1150, 0x0010_0008);
    missed.flags(60_000, 0x8);
    missed.spline(70_000, [100, 200, 10], [110, 200, 10], 1000);
    expect(missed.at(70_500)).toEqual([105, 200, 10]);
  });

  test("distances and ranges are measured from where it is carried to", () => {
    const r = rig();
    r.feed(500, "SMSG_UPDATE_OBJECT", 0x0a9, {
      blocks: 1,
      objects: [{ update: "create", guid: "55", objectType: 3, objectTypeName: "unit", pos: { x: 100, y: 230, z: 10, o: 0 }, fields: { health: 5, maxHealth: 5 } }],
    });
    expect(r.cache.units()[0]?.distance).toBeCloseTo(30, 1);
    r.spline(1000, [100, 200, 10], [100, 225, 10], 1000);
    setSystemTime(T + 3000);
    expect(r.cache.units()[0]?.distance).toBeCloseTo(5, 1);
  });

  test("it copies, serialises and prints as the plain field it was", () => {
    const r = rig();
    r.spline(1000, [100, 200, 10], [110, 200, 10], 1000);
    setSystemTime(T + 1500);
    const self = r.cache.self;
    const copy = r.cache.snapshot().self.position;
    expect(copy?.value.x).toBe(105);
    expect(JSON.parse(JSON.stringify(self)).position.value.x).toBe(105);
    setSystemTime(T + 1800);
    expect(copy?.value.x).toBe(105);
    const printed = Bun.inspect({ self }, { depth: 4 });
    expect(printed).toContain("x: 108");
    expect(printed).not.toContain("[Getter/Setter]");
    expect(printed).not.toContain("Symbol(");
  });
});

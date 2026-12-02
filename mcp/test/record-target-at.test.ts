/**
 * Where a creature target is (`unitAt`, the trace's `target.at`): the
 * client's own position for the unit, along its spline while it moves, in
 * whole yards. The recorder's deadband and the player rule are held by
 * `record-trace-recorder.test.ts` and `record-gate.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import { TARGET_AT_STEP, unitAt } from "../src/record/trace-recorder";
import { validateRow } from "../src/record/validate";

const ok = (row: unknown): boolean => validateRow("trace", row).ok;

const obs = <T>(value: T, ts: number): { value: T; ts: number; seq: number } => ({ value, ts, seq: ts });
const p = (x: number, y: number): { x: number; y: number; z: number; o: number } => ({ x, y, z: 0, o: 0 });

describe("unitAt", () => {
  test("no unit, or one the client has no position for, has none", () => {
    expect(unitAt(undefined, 1000)).toBeNull();
    expect(unitAt({ position: undefined, motion: undefined }, 1000)).toBeNull();
  });

  test("a unit standing: its last position sample, in whole yards", () => {
    expect(unitAt({ position: obs(p(-12.4, 213.6), 500), motion: undefined }, 1000)).toEqual([-12, 214]);
  });

  test("a unit on a spline newer than its sample: where the spline has brought it, and its end once it is over", () => {
    const motion = obs({ position: p(0, 0), destination: p(40, -20), durationMs: 4000, stopped: false }, 1000);
    const unit = { position: obs(p(0, 0), 900), motion };
    expect(unitAt(unit, 1000)).toEqual([0, 0]);
    expect(unitAt(unit, 3000)).toEqual([20, -10]);
    expect(unitAt(unit, 9000)).toEqual([40, -20]);
    // Before the spline's own time (a clock a moment behind): its start.
    expect(unitAt(unit, 500)).toEqual([0, 0]);
  });

  test("a stop, a spline with no end or no duration, and a sample newer than the spline", () => {
    expect(unitAt({ position: undefined, motion: obs({ position: p(7.6, 2.2), destination: undefined, durationMs: undefined, stopped: true }, 1000) }, 2000)).toEqual([8, 2]);
    expect(unitAt({ position: undefined, motion: obs({ position: p(0, 0), destination: p(10, 0), durationMs: 0, stopped: false }, 1000) }, 1000)).toEqual([10, 0]);
    const stale = obs({ position: p(0, 0), destination: p(40, 0), durationMs: 4000, stopped: false }, 1000);
    expect(unitAt({ position: obs(p(33, 3), 6000), motion: stale }, 7000)).toEqual([33, 3]);
  });
});

describe("the format", () => {
  test("a creature target may carry `at`; a player target may not", () => {
    expect(TARGET_AT_STEP).toBe(3);
    expect(ok({ ts: 1, kind: "state", data: { target: { kind: "creature", entry: 4101, hpPct: 40, at: [-12, 214] } } })).toBe(true);
    expect(ok({ ts: 1, kind: "state", data: { target: { kind: "creature", entry: 4101, hpPct: 40 } } })).toBe(true);
    expect(ok({ ts: 1, kind: "state", data: { target: { kind: "player", at: [1, 2] } } })).toBe(false);
    expect(ok({ ts: 1, kind: "state", data: { target: { kind: "creature", at: [1] } } })).toBe(false);
  });
});

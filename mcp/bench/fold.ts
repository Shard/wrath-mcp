#!/usr/bin/env bun
/**
 * The SDK's own cost of an event, with no socket, sandbox or recorder: frames
 * of `frames.ts` handed to one client as text, decoded, folded and offered to
 * its parity queries. CPU microseconds a frame, the median of `rounds` after
 * the JIT has settled.
 *
 *   bun mcp/bench/fold.ts [frames=20000] [rounds=15]
 */

import { WrathClient } from "@wrathbench/sdk";
import { selfCreateFrame } from "../test/fixtures/stub-module";
import { frame, unitCreate, UNITS } from "./frames";

const N = Number(Bun.argv[2] ?? 20_000);
const ROUNDS = Number(Bun.argv[3] ?? 15);
const client = new WrathClient({ baseUrl: "http://127.0.0.1:9", token: "bench", secret: "bench" });
let seq = 0;
const text = (f: { opcode: string; opcodeId: number; data: unknown }): string => JSON.stringify({ seq: seq++, ts: 1_700_000_000_000 + seq, ...f });
const login = [selfCreateFrame({ token: "", account: "", character: "Benchy", guid: "101" }), ...Array.from({ length: UNITS }, (_, i) => unitCreate(i))].map(text);
for (const f of login) client.events.ingest(f);
const costs: number[] = [];
for (let r = -5; r < ROUNDS; r++) {
  const frames = Array.from({ length: N }, (_, n) => text(frame(n)));
  Bun.gc(true);
  // This thread's CPU alone: the JIT's and the collector's threads are the machine's weather.
  const t = process.threadCpuUsage();
  for (const f of frames) client.events.ingest(f);
  const d = process.threadCpuUsage(t);
  if (r >= 0) costs.push((d.user + d.system) / N);
}
if (client.state.eventCount !== seq) throw new Error(`folded ${client.state.eventCount} of ${seq} frames`);
costs.sort((a, b) => a - b);
const at = (p: number): string => costs[Math.round(p * (costs.length - 1))]!.toFixed(2);
console.log(`${at(0.5)} us/frame (quartiles ${at(0.25)}\u2013${at(0.75)}, ${ROUNDS} rounds of ${N})`);
process.exit(0);

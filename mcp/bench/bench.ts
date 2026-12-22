#!/usr/bin/env bun
/**
 * What the standalone server costs, from outside: CPU time and memory of the
 * MCP server and its confined child, over stdio, against a stub module
 * (`stub-world.ts`). Because it only speaks MCP and reads /proc, any build of
 * the server is measured the same way, and several are run interleaved, round
 * by round, so a machine's changing load falls on all of them alike.
 *
 *   bun mcp/bench/bench.ts [--rounds 7] [--rates 50,500] [--seconds 3] [--only start]
 *                          [--build <name>=<command of the server>]... [--json <file>]
 *
 * With no `--build` it measures `bun mcp/src/main.ts`. `--only start` stops
 * after the first snippet. Pin it with `taskset -c <cpus>` on a busy machine.
 * Not a test: nothing asserts on a machine's speed. Linux only.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { STUB_PORT_SECRET } from "../test/fixtures/stub-module";
import { childrenOf, cpuMs, memoryMb } from "./proc";

const argv = Bun.argv.slice(2);
const flag = (name: string, or: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1]! : or;
};
const ROUNDS = Number(flag("rounds", "7"));
const RATES = flag("rates", "50,500").split(",").map(Number);
const SECONDS = Number(flag("seconds", "3"));
const START_ONLY = flag("only", "") === "start";
const MAIN = resolve(import.meta.dir, "..", "src", "main.ts");
const builds = argv.flatMap((a, i) => (argv[i - 1] === "--build" ? [a] : [])).map((b) => ({ name: b.slice(0, b.indexOf("=")), cmd: b.slice(b.indexOf("=") + 1).split(" ") }));
if (builds.length === 0) builds.push({ name: "source", cmd: ["bun", "--env-file=/dev/null", MAIN] });

/** Every sample, by build then measure. */
const samples = new Map<string, Map<string, number[]>>();
function note(build: string, measure: string, value: number): void {
  const of = samples.get(build) ?? new Map<string, number[]>();
  samples.set(build, of);
  of.set(measure, [...(of.get(measure) ?? []), value]);
}

const tmp = mkdtempSync(join(tmpdir(), "wrath-mcp-bench-"));
let world: { sent?: (n: number) => void; url?: string } = {};
const stub = await new Promise<Bun.Subprocess>((ready) => {
  const p: Bun.Subprocess = Bun.spawn(["bun", join(import.meta.dir, "stub-world.ts")], {
    stdio: ["ignore", "inherit", "inherit"],
    serialization: "json",
    ipc: (m: { baseUrl?: string; sent?: number }) => {
      if (m.baseUrl !== undefined) {
        world.url = m.baseUrl;
        ready(p);
      }
      if (m.sent !== undefined) world.sent?.(m.sent);
    },
  });
});
const pump = (rate: number): void => stub.send({ rate });
const stopPump = (): Promise<number> => new Promise((r) => ((world.sent = r), stub.send({ stop: true })));

let runs = 0;
/** One server over stdio, and the calls a client makes of it. */
function serve(cmd: string[], flags: string[] = []) {
  const dir = join(tmp, `s${++runs}`, "state");
  const env = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TMPDIR: tmp, WRATHBENCH_MODULE_URL: world.url!, WRATHBENCH_MODULE_SECRET: STUB_PORT_SECRET };
  const t0 = performance.now();
  const proc = Bun.spawn([...cmd, "--dir", dir, "--account", `BENCH${runs}`, ...flags], { cwd: tmp, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let id = 0;
  const ask = async (method: string, params: unknown = {}): Promise<any> => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
    await proc.stdin.flush();
    for (;;) {
      const i = buf.indexOf("\n");
      if (i >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        return JSON.parse(line).result;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("the server closed its stdout");
      buf += decoder.decode(value, { stream: true });
    }
  };
  const call = async (name: string, args: unknown): Promise<string> => {
    const r = await ask("tools/call", { name, arguments: args });
    if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
    return r.content[0].text;
  };
  return { t0, pid: proc.pid, ask, call, close: async () => (proc.stdin.end(), await proc.exited) };
}

/** CPU of both processes and wall time over `fn`, per `per` of whatever it did. */
async function spent(pids: { server: number; child: number }, fn: () => Promise<number>): Promise<{ wall: number; server: number; child: number }> {
  const [t, s, c] = [performance.now(), cpuMs(pids.server), cpuMs(pids.child)];
  const per = await fn();
  return { wall: (performance.now() - t) / per, server: (cpuMs(pids.server) - s) / per, child: (cpuMs(pids.child) - c) / per };
}

const LOGIN = "await connect(); await sdk.createSession({ character: 'benchy', race: 1, class: 1 }); await sleep(100, { wake: false }); state.self.level?.value";
const WORK = "const near = state.nearbyUnits().filter((u) => (u.fields.get('health')?.value ?? 0) > 100); const best = state.closest(); console.log(near.length, best?.guid); near.slice(0, 5).map((u) => ({ guid: u.guid, pos: u.position?.value }))";
/** A program of the size a long session's grows to: a main and eight files of 120 lines. */
const LIB = (k: number): string =>
  Array.from({ length: 20 }, (_, i) => `export interface Plan${k}_${i} { id: number; at?: { x: number; y: number }; note: string }\nexport async function step${k}_${i}(plan: Plan${k}_${i}, signal?: AbortSignal): Promise<string> {\n  if (signal?.aborted === true) return "aborted";\n  const at = plan.at ?? { x: ${i}, y: ${k} };\n  return \`\${plan.note} \${plan.id} \${at.x},\${at.y}\`;\n}`).join("\n");
const MAIN_TS = (v: number): string =>
  `${Array.from({ length: 8 }, (_, k) => `import { step${k}_0, type Plan${k}_0 } from "./lib/part${k}";`).join("\n")}\nexport const VERSION: number = ${v};\nexport async function once(): Promise<string> { const p: Plan0_0 = { id: VERSION, note: "n" }; return [await step0_0(p), ${Array.from({ length: 7 }, (_, k) => `await step${k + 1}_0(p)`).join(", ")}].join(); }\n`;

async function round(build: { name: string; cmd: string[] }): Promise<void> {
  const put = (m: string, v: number): void => note(build.name, m, v);
  const s = serve(build.cmd);
  await s.ask("initialize");
  await s.ask("tools/list");
  put("server start: wall ms", performance.now() - s.t0);
  put("server start: cpu ms", cpuMs(s.pid));
  put("server after start: rss MiB", memoryMb(s.pid).rss);
  put("server after start: own MiB", memoryMb(s.pid).own);

  const [t1, c1] = [performance.now(), cpuMs(s.pid)];
  await s.call("run_snippet", { code: "1 + 1" });
  put("first snippet: wall ms", performance.now() - t1);
  const child = childrenOf(s.pid)[0]!;
  put("first snippet: child cpu ms (wrapper + child)", cpuMs(child));
  put("first snippet: server cpu ms", cpuMs(s.pid) - c1);
  if (START_ONLY) {
    await s.close();
    return;
  }

  const pids = { server: s.pid, child };
  await s.call("run_snippet", { code: LOGIN });
  for (const [label, code] of [["1 + 1", "1 + 1"], ["reads the room", WORK]] as const) {
    for (let i = 0; i < 20; i++) await s.call("run_snippet", { code });
    const w = await spent(pids, async () => {
      for (let i = 0; i < 50; i++) await s.call("run_snippet", { code });
      return 50;
    });
    put(`warm snippet (${label}): wall ms`, w.wall);
    put(`warm snippet (${label}): server cpu ms`, w.server);
    put(`warm snippet (${label}): child cpu ms`, w.child);
  }

  const idle = await spent(pids, async () => (await Bun.sleep(SECONDS * 1000), SECONDS));
  put("idle in the world: server cpu ms/s", idle.server);
  put("idle in the world: child cpu ms/s", idle.child);
  for (const [who, pid] of Object.entries(pids)) {
    const m = memoryMb(pid);
    put(`idle in the world: ${who} rss MiB`, m.rss);
    put(`idle in the world: ${who} own MiB`, m.own);
  }

  const bare = serve(build.cmd, ["--no-record"]);
  await bare.ask("initialize");
  await bare.call("run_snippet", { code: LOGIN });
  const barePids = { server: bare.pid, child: childrenOf(bare.pid)[0]! };
  for (const rate of RATES) {
    // Both servers hear the same frames, one recording and one not.
    pump(rate);
    await Bun.sleep(700);
    const before = await stopPump();
    pump(rate);
    const [on, off] = await Promise.all([pids, barePids].map((p) => spent(p, async () => (await Bun.sleep(SECONDS * 1000), SECONDS))));
    const perSecond = ((await stopPump()) - before) / SECONDS;
    put(`${rate} frames/s: child cpu us/frame, not recorded`, ((off!.child - 0) / perSecond) * 1000);
    put(`${rate} frames/s: child cpu us/frame, recorded`, (on!.child / perSecond) * 1000);
    put(`${rate} frames/s: server cpu us/frame, not recorded`, (off!.server / perSecond) * 1000);
    put(`${rate} frames/s: server cpu us/frame, recorded`, (on!.server / perSecond) * 1000);
  }
  await Promise.all([s.close(), bare.close()]);

  const p = serve(build.cmd, ["--program"]);
  await p.ask("initialize");
  for (let k = 0; k < 8; k++) await p.call("write_file", { path: `lib/part${k}.ts`, content: LIB(k) });
  await p.call("write_file", { path: "main.ts", content: MAIN_TS(0) });
  const ran = await p.call("run_snippet", { code: 'import { once } from "./main"; await once()' });
  if (!ran.includes("n 0 0,0")) throw new Error(`the program did not run: ${ran}`);
  const load = await spent({ server: p.pid, child: childrenOf(p.pid)[0]! }, async () => {
    for (let v = 1; v <= 10; v++) await p.call("write_file", { path: "main.ts", content: MAIN_TS(v) });
    return 10;
  });
  put("program save and load (9 files, 1000 lines): wall ms", load.wall);
  put("program save and load (9 files, 1000 lines): server cpu ms", load.server);
  put("program save and load (9 files, 1000 lines): child cpu ms", load.child);
  await p.close();
}

try {
  for (const b of builds) await round(b); // one round unrecorded: the page cache is warm for every build
  samples.clear();
  for (let r = 0; r < ROUNDS; r++) for (const b of builds) await round(b);
} finally {
  stub.kill();
  rmSync(tmp, { recursive: true, force: true });
}

const q = (xs: number[], p: number): number => [...xs].sort((a, b) => a - b)[Math.round(p * (xs.length - 1))]!;
const fmt = (n: number): string => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
console.log(`median (quartiles) of ${ROUNDS} interleaved rounds, Bun ${Bun.version}\n`);
console.log(`| | ${builds.map((b) => b.name).join(" | ")} |`);
console.log(`|---|${builds.map(() => "---").join("|")}|`);
for (const m of samples.get(builds[0]!.name)!.keys()) {
  console.log(`| ${m} | ${builds.map((b) => ((xs) => `${fmt(q(xs, 0.5))} (${fmt(q(xs, 0.25))}–${fmt(q(xs, 0.75))})`)(samples.get(b.name)!.get(m)!)).join(" | ")} |`);
}
const out = flag("json", "");
if (out !== "") writeFileSync(out, JSON.stringify(Object.fromEntries([...samples].map(([k, v]) => [k, Object.fromEntries(v)])), null, 1));
process.exit(0);

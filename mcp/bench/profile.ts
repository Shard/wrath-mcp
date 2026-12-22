#!/usr/bin/env bun
/**
 * Where the sandbox child's CPU goes with a session in the world: the child
 * run from source under Bun's CPU profiler against `stub-world.ts`, and its
 * costliest functions by self time, with file and line. The child runs
 * unconfined here (`unconfined.ts`) and no model's code is in it.
 *
 *   bun mcp/bench/profile.ts [--rate 500] [--seconds 10] [--no-record] [--top 25] [--keep <file>]
 *
 * `--rate 0` profiles the start and an idle world.
 */

import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { portSecretLeaser } from "../src/module-auth";
import { SessionWriter } from "../src/record/writer";
import { SandboxHost } from "../src/sandbox/host";
import { Scratchpad } from "../src/scratchpad";
import { STUB_PORT_SECRET } from "../test/fixtures/stub-module";

const argv = Bun.argv.slice(2);
const flag = (name: string, or: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1]! : or;
};
const RATE = Number(flag("rate", "500"));
const SECONDS = Number(flag("seconds", "10"));
const ROOT = resolve(import.meta.dir, "..", "..");

class ProfiledHost extends SandboxHost {
  override get confinePath(): string {
    return join(import.meta.dir, "unconfined.ts");
  }
}

const tmp = mkdtempSync(join(tmpdir(), "wrath-mcp-profile-"));
process.env["TMPDIR"] = tmp;
let baseUrl = "";
const stub = await new Promise<Bun.Subprocess>((ready) => {
  const p: Bun.Subprocess = Bun.spawn(["bun", join(import.meta.dir, "stub-world.ts")], {
    stdio: ["ignore", "inherit", "inherit"],
    serialization: "json",
    ipc: (m: { baseUrl?: string }) => {
      baseUrl = m.baseUrl ?? baseUrl;
      ready(p);
    },
  });
});
const token = "b".repeat(32);
const secret = (await (await fetch(`${baseUrl}/lease`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${STUB_PORT_SECRET}` }, body: JSON.stringify({ token, account: "BENCH" }) })).json()) as { secret: string };
const writer = new SessionWriter({ dir: join(tmp, "session"), id: "bench", stack: { version: "bench" }, token, log: () => {} });
writer.open();
const host = new ProfiledHost({ moduleUrl: baseUrl, token, secret: secret.secret, scratchpad: new Scratchpad(join(tmp, "pad.md")), snippetTimeoutMs: 30_000, pingGraceMs: 5_000, logSink: () => {}, ...(argv.includes("--no-record") ? {} : { record: { writer } }) });
const login = await host.evalSnippet("await connect(); await sdk.createSession({ character: 'benchy', race: 1, class: 1 }); await sleep(200, { wake: false }); state.self.level?.value");
if (!login.ok) throw new Error(login.error);
if (RATE > 0) stub.send({ rate: RATE });
await Bun.sleep(SECONDS * 1000);
const facts = await host.evalSnippet("JSON.stringify({ folded: state.eventCount, refused: events.recent().filter((e) => e.schemaError !== undefined).length, cpuMs: Math.round((process.cpuUsage().user + process.cpuUsage().system) / 1000) })");
console.log(facts.value);
if (!/\\"refused\\":0,/.test(facts.value ?? "")) throw new Error("the SDK's schemas refuse a fixture frame");
await host.evalSnippet("process.exit(0)").catch(() => {});
await Bun.sleep(500);
const file = readdirSync(tmp).find((f) => f.endsWith(".cpuprofile"));
if (file === undefined) throw new Error("the child wrote no profile");
const keep = flag("keep", "");
if (keep !== "") copyFileSync(join(tmp, file), keep);

interface Node { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }
const prof = JSON.parse(readFileSync(join(tmp, file), "utf8")) as { nodes: Node[]; samples: number[]; timeDeltas: number[] };
const byId = new Map(prof.nodes.map((n) => [n.id, n]));
const parent = new Map(prof.nodes.flatMap((n) => (n.children ?? []).map((c) => [c, n.id] as const)));
const at = (n: Node): string => `${n.callFrame.functionName || "(anonymous)"} ${n.callFrame.url.replace("file://", "").replace(`${ROOT}/`, "")}:${n.callFrame.lineNumber + 1}`;
const self = new Map<string, number>();
const total = new Map<string, number>();
let all = 0;
prof.samples.forEach((id, i) => {
  // A sample's delta spans whatever sleep came before it, so each counts for one interval at most.
  const dt = Math.min(prof.timeDeltas[i] ?? 0, 250) / 1000;
  const leaf = byId.get(id)!;
  if (leaf.callFrame.functionName === "(idle)") return;
  all += dt;
  self.set(at(leaf), (self.get(at(leaf)) ?? 0) + dt);
  const seen = new Set<string>();
  for (let n: number | undefined = id; n !== undefined; n = parent.get(n)) seen.add(at(byId.get(n)!));
  for (const k of seen) total.set(k, (total.get(k) ?? 0) + dt);
});
for (const [title, of] of [["self", self], ["total", total]] as const) {
  console.log(`\n${title} ms, of ${all.toFixed(0)} sampled`);
  for (const [k, v] of [...of].sort((a, b) => b[1] - a[1]).slice(0, Number(flag("top", "25")))) console.log(`${v.toFixed(1).padStart(8)}  ${((100 * v) / all).toFixed(1).padStart(5)}%  ${k}`);
}
await host.stop();
stub.kill();
rmSync(tmp, { recursive: true, force: true });
process.exit(0);

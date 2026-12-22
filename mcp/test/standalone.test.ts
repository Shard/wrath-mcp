/**
 * The standalone executable (`scripts/build-exe.ts`, `src/exe.ts`), built
 * here and run as a user would have it: alone in a directory, no Bun on the
 * PATH, no source tree in reach. It serves MCP over stdio, and its sandbox
 * child is as confined as the source's, proven by the kernel's answers.
 *
 * The rest of the suite proves the same of it, assertion for assertion, with
 * `fixtures/standalone.ts` preloaded.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { API_MD_PATH } from "@wrathbench/sdk";
import { launchFrom } from "../src/launch";
import { landlockAbi } from "../src/sandbox/confine";
import { SandboxHost } from "../src/sandbox/host";
import { Scratchpad } from "../src/scratchpad";
import { startStubModule, STUB_PORT_SECRET } from "./fixtures/stub-module";

const ROOT = resolve(import.meta.dir, "..", "..");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "wrath-mcp-exe-")));
const exe = join(dir, "bin", "wrath-mcp");
/** A working directory that would load code and a secret into any Bun started in it with its defaults. */
const hostile = join(dir, "hostile");
const stub = startStubModule();
const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("not the module") });

beforeAll(() => {
  const built = Bun.spawnSync([process.execPath, join(ROOT, "scripts", "build-exe.ts"), "--outfile", exe], { cwd: ROOT });
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  mkdirSync(hostile);
  writeFileSync(join(hostile, ".env"), "WRATHBENCH_PLANTED=1\n");
  writeFileSync(join(hostile, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
  writeFileSync(join(hostile, "planted.ts"), `require("node:fs").writeFileSync(${JSON.stringify(join(hostile, "ran"))}, "")\n`);
}, 60_000);
afterAll(async () => {
  await stub.stop();
  await other.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

describe("the sandbox child of the executable", () => {
  const hosts: SandboxHost[] = [];
  afterEach(async () => {
    // Back to what the run was started on: the source, or the executable `fixtures/standalone.ts` was given.
    launchFrom(process.env["WRATH_MCP_EXE"]);
    await Promise.all(hosts.splice(0).map((h) => h.stop()));
  });
  function makeHost(o: { entryPath?: string } = {}): SandboxHost {
    launchFrom(exe);
    const host = new SandboxHost({ moduleUrl: stub.baseUrl, token: "t", scratchpad: new Scratchpad(join(dir, "pad.md")), snippetTimeoutMs: 10_000, pingGraceMs: 2_000, logSink: () => {}, ...o });
    hosts.push(host);
    return host;
  }
  const answer = async (host: SandboxHost, code: string): Promise<unknown> => {
    const r = await host.evalSnippet(code);
    if (!r.ok) throw new Error(r.error);
    return JSON.parse(r.value ?? "null");
  };
  const refusal = (attempt: string): string => `await (async () => { try { ${attempt}; return "ALLOWED"; } catch (e) { return e.code ?? String(e); } })()`;
  const read = (path: string): string => refusal(`(await import("node:fs")).readFileSync(${JSON.stringify(path)})`);

  test("reads the reference built into it and nothing of the machine's but what it runs on", async () => {
    const host = makeHost();
    expect(await answer(host, "String(Bun.hash(await Bun.file(API_MD_PATH).text()))")).toBe(String(Bun.hash(readFileSync(API_MD_PATH, "utf8"))));
    expect(await answer(host, read(exe))).toBe("ALLOWED");
    // Narrower than from source: no package directory is granted, the SDK's included.
    for (const path of [join(ROOT, "LICENSE"), API_MD_PATH, join(hostile, ".env"), join(dir, "bin"), tmpdir(), process.env["HOME"] ?? "/root", `/proc/${process.pid}/cmdline`]) {
      expect([path, await answer(host, read(path))]).toEqual([path, "EACCES"]);
    }
    expect(await answer(host, refusal(`(await import("node:fs")).writeFileSync(${JSON.stringify(join(dir, "w"))}, "x")`))).toBe("EACCES");
  });

  test("dials the module's port alone, binds nothing, and executes nothing but itself, confined still", async () => {
    const host = makeHost();
    const dial = (port: number): string => `await new Promise(async (r) => { const s = (await import("node:net")).connect(${port}, "127.0.0.1"); s.once("connect", () => (s.destroy(), r("OPEN"))); s.once("error", (e) => r(e.code)); })`;
    expect(await answer(host, dial(Number(new URL(stub.baseUrl).port)))).toBe("OPEN");
    expect(await answer(host, dial(other.port!))).toBe("EACCES");
    expect(await answer(host, refusal('Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })'))).toBe("EACCES");
    expect(await answer(host, refusal('Bun.spawn(["/bin/sh", "-c", "true"])'))).toBe("EACCES");
    if (landlockAbi() >= 6) expect(await answer(host, refusal(`process.kill(${process.pid}, 0)`))).toBe("EPERM");
    // The binary is a whole Bun when asked to be one (BUN_BE_BUN): in the same domain it does not even start.
    const again = `const p = Bun.spawn([process.execPath, "-e", "console.log('STARTED')"], { env: { BUN_BE_BUN: "1" }, stdout: "pipe", stderr: "ignore" }); const out = await new Response(p.stdout).text(); await p.exited; return [out, p.exitCode === 0].join()`;
    expect(await answer(host, again)).toBe(",false");
  });

  test("a snippet imports the SDK the child runs on, and zod", async () => {
    const host = makeHost();
    expect(await answer(host, '(await import("@wrathbench/sdk")).WrathClient === sdk.constructor')).toBe(true);
    expect(await answer(host, 'typeof (await import("zod")).z.object')).toBe("function");
  });

  test("a harness's own child entry is refused, not swapped for the built-in one", async () => {
    await expect(makeHost({ entryPath: "/srv/harness/entry.ts" }).start()).rejects.toThrow("runs only its own sandbox child");
  });
});

test("alone, from a hostile directory with no bun on the PATH: serves MCP, loads a program and runs a snippet of it", async () => {
  const proc = Bun.spawn([exe, "--program", "--dir", join(dir, "state")], {
    cwd: hostile,
    env: { PATH: "/nonexistent", HOME: dir, TMPDIR: dir, WRATHBENCH_MODULE_URL: stub.baseUrl, WRATHBENCH_MODULE_SECRET: STUB_PORT_SECRET },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const call = (id: number, name: string, args: unknown): object => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize" },
    call(2, "write_file", { path: "lib/a.ts", content: "export const seven: number = 7;" }),
    call(3, "write_file", { path: "main.ts", content: 'import { seven } from "./lib/a";\nexport async function go(): Promise<number> {\n  return seven;\n}\nexport async function fall() {\n  throw new Error("here");\n}' }),
    call(4, "run_snippet", { code: 'import { go } from "./main"; await go()' }),
    call(5, "run_snippet", { code: "Object.keys(process.env).filter((k) => k.includes('PLANTED')).length" }),
    call(6, "run_snippet", { code: 'import { fall } from "./main"; await fall()' }),
  ];
  const reader = proc.stdout.getReader();
  let buf = "";
  const texts: string[] = [];
  for (const r of requests) {
    proc.stdin.write(`${JSON.stringify(r)}\n`);
    await proc.stdin.flush();
    while (!buf.includes("\n")) buf += new TextDecoder().decode((await reader.read()).value);
    texts.push((JSON.parse(buf.slice(0, buf.indexOf("\n"))) as { result: { content?: { text: string }[] } }).result.content?.[0]?.text ?? "");
    buf = buf.slice(buf.indexOf("\n") + 1);
  }
  proc.stdin.end();
  expect(await proc.exited).toBe(0);
  expect(texts[2]).toContain("routines: fall, go");
  expect(texts[3]).toEndWith("=> 7");
  expect(texts[4]).toEndWith("=> 0");
  expect(texts[5]).toContain("Error: here");
  expect(await Bun.file(join(hostile, "ran")).exists()).toBe(false);
}, 30_000);

test("says whose work is built into it", () => {
  const out = Bun.spawnSync([exe, "licences"]).stdout.toString();
  for (const s of ["Mark Beukers", "Colin McDonnell", "JavaScriptCore"]) expect(out).toContain(s);
});

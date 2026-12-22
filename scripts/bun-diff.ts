/**
 * What a model would see change on a Bun bump: a fixed set of good and broken
 * snippets, run through the real confined sandbox child on two Bun binaries,
 * and every difference in the results printed.
 *
 *   bun scripts/bun-diff.ts <old bun> <new bun> [snippets.jsonl]
 *
 * Each binary runs this file with `--capture`, itself first on PATH, so the
 * host, the wrapper and the child all run on it. The snippets run twice: in a
 * bare sandbox and in one hosting a program, against the test suite's stub
 * module, no game stack. Each binary captures twice; what differs between its
 * own two captures is noise and is left out, and named, so read that list too.
 *
 * With a file of snippets (one `{"code": string}` a line, a run's own say),
 * each is compiled only, never run, and the compiled JS or the parse error
 * compared: the transpiler's half, over what models really write.
 *
 * Exits 1 when anything a model would see differs.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileOneOff, compileSnippet } from "../mcp/src/sandbox/rewrite";
import { SandboxHost } from "../mcp/src/sandbox/host";
import { leaseSessionSecret } from "../mcp/src/module-auth";
import { Scratchpad } from "../mcp/src/scratchpad";
import { Workspace } from "../mcp/src/workspace";
import { startStubModule, STUB_PORT_SECRET } from "../mcp/test/fixtures/stub-module";

/** Run in order in one sandbox: a later one may read what an earlier one left. */
const SNIPPETS: readonly string[] = [
  // Values as they come back.
  "40 + 2", "undefined", "null", "'text'", "-0", "NaN", "123n", "[1, , 3]", "[]", "({})", "Symbol('s')", "/a+/gi",
  "({ a: 1, 'b-c': [1, 2, { d: { e: { f: { g: 1 } } } }], s: 'it\\'s \"q\"\\n', u: undefined, n: null, big: 12n })",
  "Array.from({ length: 150 }, (_, i) => i)", "Array.from({ length: 30 }, (_, i) => ({ id: i, name: 'u' + i, pos: { x: i / 3, y: -i } }))",
  "'x'.repeat(300)", "'line\\nline'", "new Map([['a', 1], [{ k: 1 }, [2]]])", "new Set([1, 'b', { c: 1 }])", "new WeakMap()",
  "new Date(0)", "new Date(NaN)", "new Error('plain')", "new TypeError('t', { cause: new Error('inner') })", "new AggregateError([new Error('a'), 'b'], 'many')",
  "Object.assign(new Error('fields'), { code: 'E_X', at: { x: 1 } })",
  "class Foo { a = 1; #b = 2; get c() { return 3; } }; new Foo()", "new (class extends Map { extra = 1 })([[1, 2]])", "Object.create(null)", "Object.create({ inherited: 1 }, { own: { value: 1, enumerable: true }, hidden: { value: 2 } })",
  "({ get a() { return 1; }, set b(v) {}, get c() { return 1; }, set c(v) {} })", "const o: any = { n: 1 }; o.self = o; return o;",
  "() => 1", "async function named() {}", "function* gen() {}", "class A {}", "(class B extends Array {})", "Math.max", "Math", "JSON", "Promise.resolve(1)", "({ p: Promise.resolve({ a: 1 }), q: new Promise(() => {}) })",
  "new Uint8Array([1, 2, 3])", "new Float64Array(3)", "new ArrayBuffer(4)", "Buffer.from('hi')", "new URL('http://a.b/c?d=e#f')", "new URLSearchParams('a=1&b=2')", "new Headers({ a: 'b' })", "new Response('x')", "new Request('http://a.b/')", "new Blob(['abc'], { type: 'text/plain' })",
  "new AbortController()", "AbortSignal.timeout(60_000).aborted", "new Event('x').type", "[1, 2, 3].entries()", "new Map([[1, 2]]).values()", "new Proxy({ a: 1 }, {})", "globalThis === global", "typeof globalThis", "({ ['a b']: 1, 1: 2, [Symbol.iterator]: 3 })", "[undefined, null, NaN, -0, 1e21, 1e-7]", "'\\u001b[31mred'", "['\\t', '\\\\', '\\u0000', '\u{1F600}']",
  // Logs.
  "console.log('a', 1, { b: [1, { c: 2 }] }, [1, 2], null, undefined); console.error(new Error('logged')); console.info('%s is %d', 'x', 5); console.warn(new Map([['k', { v: 1 }]])); console.debug([['nested', ['deep', ['deeper', ['deepest', ['x']]]]]]);",
  "console.log(); console.log(''); console.log('same'); console.log('same'); console.log('same')", "console.table([{ a: 1, b: 2 }, { a: 3 }])", "console.dir({ a: { b: { c: { d: 1 } } } })", "console.group('g'); console.log('in'); console.groupEnd()", "console.log(Object.defineProperty({ shown: 1 }, 'hidden', { value: 2, enumerable: false }))",
  "console.log([1.5, 'two', { three: 3 }].map((x) => [x, typeof x]))", "console.log(new (class Unit { guid = '0x1'; pos = { x: 1.25, y: 2 } })())",
  // Throws.
  "null.x", "undefined.foo.bar", "const a = {}; a.b.c.d", "let q; q()", "({}).foo()", "[].x.y", "nope", "nope()", "typeof nope", "const c = 1; c = 2", "x1; let x1 = 1", "new (() => {})()", "new 5", "null[Symbol.iterator]", "const { z } = null", "const [z1] = undefined", "const [z2] = 5", "for (const x of 5) {}", "for (const x of {}) {}", "[...undefined]", "Math.max(...5)", "1 in 'a'", "({}) instanceof 5", "class P { #x; static t(o) { return o.#x } }; P.t({})",
  "JSON.parse('{bad')", "JSON.parse('')", "JSON.parse('[1,]')", "JSON.parse(undefined)", "JSON.stringify({ a: 1n })", "const cyc: any = {}; cyc.a = { b: cyc }; JSON.stringify(cyc)", "1n + 1", "BigInt('x')", "BigInt(1.5)", "new Array(-1)", "'a'.repeat(-1)", "(1).toFixed(200)", "new RegExp('(')", "decodeURIComponent('%')", "structuredClone(() => {})", "Object.defineProperty(Object.freeze({}), 'a', { value: 1 })", "'use strict'; Object.freeze([1]).push(2)", "new Intl.NumberFormat('xx-invalid-locale-zz')", "Symbol() + ''", "new Proxy({}, null)", "Reflect.construct(1)", "[].reduce((a, b) => a)", "atob('*')", "new URL('nope')",
  "function rec() { return rec() + 1; } rec()", "throw 'a string'", "throw { status: 'odd', n: 1 }", "throw null", "throw undefined", "throw new Error('')", "throw new Error('multi\\nline')", "await Promise.reject(new RangeError('async'))", "await Promise.any([Promise.reject(new Error('1')), Promise.reject(2)])", "await Promise.all([1, Promise.reject('x')])", "eval('1 +')", "eval('foo bar')", "new Function('return }')", "(0, eval)('let let = 1')",
  "globalThis.bag = () => ({ items: [] }); bag().map((x) => x)", "bag().items.filter(5)", "[1].map(undefined)", "[3, 1].sort(5)", "'abc'.foo()", "(5).foo()", "state.units().map((u) => u.nope.deep)", "state.self.foo.bar", "sdk.noSuchCall()", "sdk.noSuch.call()", "await sdk.moveTo()", "await scratchpad.write(5)", "await sleep(-1)", "await sleep('x')", "await sleep(1)",
  // Syntax.
  "const b = ;", "return state.player).x", "x: x: 1", "if (", "foo(", "[1, 2", "{ a: 1, b: }", "const a = { b: 1 c: 2 }", "let let = 1", "const x;", "let d = 1; let d = 2", "const f1 = 1; function f1() {}", "break", "continue", "for (const i = 0, i < 5; i++) {}", "'unterminated", "`unterminated ${1", "\"a\nb\"", "/unterminated", "await await", "async () => { await }", "function () {}", "class { }", "class X { constructor() {} constructor() {} }", "class Y extends Object { constructor() { this.a = 1 } }; new Y()", "return return", "1 = 2", "a + 1 = 3", "5++", "delete x9", "import x from 'nowhere'", "import { a } from 'node:nope'", "import fs from 'node:fs'; fs.existsSync('/etc/passwd')", "await import('nowhere')", "await import('./nope')", "require('nope')", "require('node:nope')", "export const a = 1", "export default 5", "const { a, ...b, c } = {}", "((a)) => 1", "new a?.()", "a ?? b || c", "-1 ** 2", "0777", "'\\08'", "if (true) function zz() {}", "var v1 = 1; var v1 = 2; v1", "enum E { A, B = 5 } E", "namespace N { export const q = 1 } N.q", "interface I { a: number } const i: I = { a: 1 }; i", "type T = string; let t1: T = 'a'; t1", "let nn = <any>5; nn", "let as1 = 5 as unknown as string; as1", "let sat = { a: 1 } satisfies object; sat", "const nonnull = [1][0]!; nonnull", "@dec class D {}", "abstract class Ab { abstract m(): void } Ab.name", "declare const zzz: number; 1", "using r = { [Symbol.dispose]() { console.log('disposed') } }; 1", "for await (const x of [1, 2]) console.log(x)", "label: for (;;) { break label }", "break nolabel", "with ({}) {}", "yield 1", "super.x", "new.target", "arguments", "this", "import.meta", "import.meta.url", "import.meta.dir", "// only a comment", "", " ", ";", "/* open", "}", "})", "}; 1; {", "<div/>", "#priv", "a b c", "1..toString()", "1.toString()", "\u201Cquotes\u201D", "x = \u2019a\u2019", "await sdk.moveTo({ x: 1, y: 2 z: 3 })", "while (true) { if (x) { break }", "const s = 'it's'", "async function f9() { return 1 } await f9(", "return {\n  a: 1,\n  b: 2,\n", "if (a) {\n  b()\n}}\nelse { c() }", "let a1 = 1\nlet b1 = a1 +\nconst c1 = 2",
  // Many diagnostics at once.
  "const a = ;\nconst b = ;\nconst c = ;", "let d1 = 1; let d1 = 2; let d2 = 1; let d2 = 2",
  // Persistence and names.
  "let keep = 1; const kept = { a: 1 }; function keepFn() { return 5 } class KeepC {}", "[keep, kept, keepFn(), KeepC]", "var { p1, p2: [p3] } = { p1: 1, p2: [2] }; p3", "[p1, p3]", "keepFn.toString()", "((a, b) => { return a + b; }).toString()", "(async () => { for (const x of [1]) { if (!x) { continue } } }).toString()", "Math.max.toString()", "(class Q { static z = 1; m() {} }).toString()", "keepFn.name + (() => {}).name + (class {}).name", "const Named = class {}; Named.name",
  // Stacks a model reads by printing them.
  "function outer() { return inner() } function inner() { return new Error('stack').stack } outer()", "try { null.x } catch (e) { return e.stack }", "async function a2() { await sleep(1); throw new Error('later') } try { await a2() } catch (e) { return e.stack }", "[1].map(function cb() { return new Error('cb').stack })[0]", "eval('(function ev() { return new Error(\"ev\").stack })()')", "try { JSON.parse('{') } catch (e) { return [e.name, e.message, e.line, e.column, Object.keys(e)] }", "Error.stackTraceLimit", "try { await import('nowhere') } catch (e) { return [e.name, e.message, e.code, String(e)] }", "try { new Function('a b') } catch (e) { return [e.name, e.message, e.stack] }", "try { rec() } catch (e) { return [e.name, e.message] }",
  // Time, numbers, locale.
  "const t0 = performance.now(); await sleep(50); const dt = performance.now() - t0; dt >= 49 && dt < 90", "const order = []; setTimeout(() => order.push('t0'), 0); setTimeout(() => order.push('t1'), 1); setImmediate(() => order.push('imm')); queueMicrotask(() => order.push('micro')); process.nextTick(() => order.push('tick')); await sleep(20); order", "const ti = setTimeout(() => {}, 5); clearTimeout(ti); typeof ti + ' ' + ti.constructor.name", "setInterval(() => {}, 100000)", "new Date(1700000000000).toLocaleString('en-US', { timeZone: 'UTC' })", "new Date(1700000000000).toString()", "new Date(1700000000000).toLocaleDateString()", "(1234567.891).toLocaleString()", "(1234567.891).toLocaleString('de-DE')", "0.1 + 0.2", "[10, 9, 1].sort()", "['b', 'a', 'C', '\u00e9'].sort((a, b) => a.localeCompare(b))", "new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeZone: 'UTC' }).format(0)", "'a-b_c'.split(/[-_]/)", "'aXbX'.replaceAll('X', '-')", "Object.groupBy([1, 2, 3], (x) => (x % 2 ? 'odd' : 'even'))",
  // The process and what the sandbox refuses.
  "Bun.version.length > 0", "process.version.length > 0", "Object.keys(process.env).sort()", "await fetch('http://example.com')", "new WebSocket('ws://example.com')", "Bun.spawnSync(['ls'])", "Bun.spawn(['/bin/ls'])", "await Bun.file('/etc/passwd').text()", "await Bun.write('/tmp/bun-diff-x', 'a')", "require('node:fs').readFileSync('/etc/passwd', 'utf8')", "require('node:fs').readdirSync('/')", "require('node:fs').writeFileSync('/tmp/bun-diff-x', 'a')", "await Bun.connect({ hostname: '127.0.0.1', port: 9, socket: { data() {} } })", "Bun.serve({ port: 0, fetch: () => new Response('x') })", "Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })", "Bun.udpSocket({})", "await require('node:dns').promises.lookup('example.com')", "new Worker('data:text/javascript,1')", "require('node:child_process').execSync('ls')", "await Bun.$`ls /`", "new (require('bun:sqlite').Database)('/tmp/x.db')", "process.kill(1, 0)", "process.cwd().length > 0", "process.chdir('/')", "alert('x')", "prompt('x')", "confirm('x')",
  "Bun.inspect({ a: 1 })", "typeof Bun.diff", "typeof Promise.allKeyed", "typeof Temporal", "typeof navigator + typeof window + typeof document + typeof self", "await Bun.file(API_MD_PATH).exists()",
  // Background faults: the notice and the log.
  "setTimeout(() => { throw new Error('bg timer') }, 5); await sleep(60)", "Promise.reject(new Error('bg reject')); await sleep(60)", "Promise.reject({ odd: 1 }); await sleep(60)", "(async () => { null.bg })(); await sleep(60)", "setTimeout(() => nope2(), 5); await sleep(60)", "events.on('x', 5)", "await events.waitFor('never', { timeoutMs: 20 })", "await new Promise((r) => setTimeout(r, 5000))",
  "const big1 = Array.from({ length: 5000 }, (_, i) => ({ i })); big1",
];

/** What a session's own objects read as, and the refusals of the SDK's calls. */
const SESSION: readonly string[] = [
  'await connect(); return (await sdk.createSession({ character: "Thalvorn", race: 1, class: 2 })).character;',
  "await sleep(200); state.self", "state", "sdk", "events", "scratchpad", "signal", "state.units()", "state.bag()", "state.bag().map((x) => x)", "Object.keys(state)", "state.quests()", "console.log(state.self, state.units())",
  "await sdk.moveTo({ x: 'a' })", "await sdk.moveTo({ x: 1, y: 2, z: 3 })", "await sdk.castSpell('nope')", "await sdk.interact('nope')", "await sdk.interact(undefined)", "await sdk.say(5)", "await sdk.raw({ opcode: 'X' })", "sdk.moveTo.toString().length > 0",
  "while (true) {}", "keep", "process.exit(3)", "1", "throw new Error('after')",
];

/** What a session reads as once its module is gone. */
const DOWN: readonly string[] = ["await sdk.say('x')", "await sdk.moveTo({ x: 1, y: 2, z: 3 })", "await connect()", "await sdk.createSession({ character: 'Other', race: 1, class: 2 })", "await sdk.health()", "events.connected", "await new (sdk.constructor as any)({ token: 'a', baseUrl: 'http://127.0.0.1:1' }).say('x')"];

/** Files a program is written with, good and broken, one after another; each load's answer is kept. */
const FILES: readonly (readonly [string, string])[] = [
  ["main.ts", "export async function ok(args) { console.log('hi', args); await sleep(5); return { done: 1 }; }"],
  ["main.ts", "export async function ok() { await sleep(5); null.x; }"],
  ["main.ts", "import { a } from './lib';\nexport async function ok() { return a; }"],
  ["lib.ts", "export const b = 1;"], ["lib.ts", "export const a = ;\nconst q = ;"], ["lib.ts", "x: x: 1"], ["lib.ts", "export const a: number = 5;\nthrow new Error('at load');"], ["lib.ts", "export const a = 5;\nnope();"],
  ["lib.ts", "export const a = 5; export const a = 6;"], ["lib.ts", "import './main';\nexport const a = 5;"], ["lib.ts", "import x from 'lodash';\nexport const a = x;"], ["lib.ts", "import data from './d.json';\nexport const a = data;"], ["d.json", "{ bad"], ["d.json", '{ "k": [1, 2] }'],
  ["lib.ts", "((a)) => 1; export const a = 1;"], ["lib.ts", "export enum E { A }\nexport const a = E.A;\nexport function deep() { return new Error('here').stack; }"], ["lib.ts", "await new Promise(() => {});\nexport const a = 1;"], ["lib.ts", "export const a = 1;"],
];

interface Captured { key: string; code: string; seen: unknown }

async function captureOne(program: boolean, out: Captured[]): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "bun-diff-"));
  const stub = startStubModule();
  const token = "bun-diff-token-0001";
  const lease = await leaseSessionSecret({ moduleUrl: stub.baseUrl, token, account: "RUNNER", env: { WRATHBENCH_MODULE_SECRET: STUB_PORT_SECRET } });
  if (lease.secret === undefined) throw new Error("the stub module gave no lease");
  const host = new SandboxHost({
    moduleUrl: stub.baseUrl,
    token,
    secret: lease.secret,
    account: "RUNNER",
    scratchpad: new Scratchpad(join(dir, "scratchpad.md")),
    snippetTimeoutMs: 1_500,
    pingGraceMs: 1_000,
    logSink: () => {},
    ...(program ? { program: { workspace: new Workspace(join(dir, "program")), beatMs: 200 } } : {}),
  });
  const mode = program ? "program" : "bare";
  const scrub = (v: unknown): unknown =>
    JSON.parse(
      JSON.stringify(v, (k, x: unknown) => (k === "durationMs" ? undefined : typeof x === "bigint" ? `${x}n` : x) ?? null)
        .replaceAll(dir, "<dir>")
        .replaceAll(stub.baseUrl, "<module>")
        .replaceAll(new URL(stub.baseUrl).port, "<port>")
        .replace(/\b1[789]\d{11}\b/g, "1700000000000")
        .replace(/\b\d+s ago\b/g, "0s ago"),
    );
  const keep = (kind: string, n: number, code: string, seen: unknown): void => {
    out.push({ key: `${mode}/${kind}/${n}`, code, seen: scrub({ seen, notices: host.drainNotices().map((x) => [x.kind, x.text]) }) });
  };
  try {
    if (program) {
      for (const [n, [path, content]] of FILES.entries()) {
        const wrote = await host.program!.writeFile(path, content);
        const ran = path === "main.ts" || content.startsWith("export const a = 1;") || content.includes("enum") ? await host.program!.startRoutine({ name: "ok", args: { n } }) : null;
        await Bun.sleep(150);
        keep("file", n, `${path}: ${content}`, { wrote, ran, lines: host.program!.routineLines(), facts: host.program!.drainFacts() });
      }
      keep("file", FILES.length, "import { a, deep } from './lib'", await host.evalSnippet("import { a } from './lib';\nimport nope from './gone';\na"));
      keep("file", FILES.length + 1, "import './lib' for a missing name", await host.evalSnippet("import { zed } from './lib';\nzed"));
    }
    for (const [n, code] of SNIPPETS.entries()) keep("snippet", n, code, await host.evalSnippet(code));
    for (const [n, code] of SESSION.entries()) keep("session", n, code, await host.evalSnippet(code));
    await stub.stop();
    for (const [n, code] of DOWN.entries()) keep("down", n, code, await host.evalSnippet(code));
  } finally {
    await host.stop();
    await stub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every leaf of `a` and `b`, by path, that differs. */
function walk(a: unknown, b: unknown, at: string, out: { at: string; a: string; b: string }[]): void {
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${at}.${k}`, out);
    return;
  }
  if (!Object.is(a, b)) out.push({ at, a: String(a), b: String(b) });
}

if (process.argv[2] === "--capture") {
  const out: Captured[] = [];
  await captureOne(false, out);
  await captureOne(true, out);
  writeFileSync(process.argv[3]!, JSON.stringify(out));
  process.exit(0);
} else if (process.argv[2] === "--compile") {
  // One line a snippet: the hash of what it compiles to, or its parse error whole.
  const out: string[] = [];
  const say = (f: () => { statementsBody: string; expressionBody: string; canTryExpression: boolean }): string => {
    try {
      const c = f();
      return `js ${Bun.hash(`${c.statementsBody}\0${c.expressionBody}\0${c.canTryExpression}`).toString(36)}`;
    } catch (e) {
      const all = e instanceof AggregateError ? e.errors : [e];
      return `error ${all.map((x: { message?: string; position?: { line?: number; column?: number } }) => `${x.message} @${x.position?.line}:${x.position?.column}`).join(" | ")}`;
    }
  };
  for (const line of readFileSync(process.argv[4]!, "utf8").split("\n")) {
    if (line.length === 0) continue;
    const { code } = JSON.parse(line) as { code: string };
    out.push(JSON.stringify([say(() => compileSnippet(code)), say(() => compileOneOff(code, { root: "/w" }))]));
  }
  writeFileSync(process.argv[3]!, out.join("\n"));
  process.exit(0);
}

const [oldBun, newBun, corpus] = process.argv.slice(2).map((p) => resolve(p));
if (oldBun === undefined || newBun === undefined) {
  console.error("usage: bun scripts/bun-diff.ts <old bun> <new bun> [snippets.jsonl]");
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), "bun-diff-run-"));
const run = async (bun: string, name: string, args: string[]): Promise<string> => {
  const bin = join(work, name);
  mkdirSync(bin, { recursive: true });
  symlinkSync(bun, join(bin, "bun"));
  const file = join(work, `${name}.out`);
  const p = Bun.spawn([bun, import.meta.path, args[0]!, file, ...args.slice(1)], { env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}` }, stdio: ["ignore", "inherit", "inherit"] });
  if ((await p.exited) !== 0) throw new Error(`${name}: exited ${p.exitCode}`);
  return readFileSync(file, "utf8");
};
let differ = 0;
try {
  const [a1, a2, b1, b2] = await Promise.all([run(oldBun, "old-1", ["--capture"]), run(oldBun, "old-2", ["--capture"]), run(newBun, "new-1", ["--capture"]), run(newBun, "new-2", ["--capture"])]).then((r) => r.map((t) => JSON.parse(t) as Captured[]));
  const noisy: string[] = [];
  for (const [i, x] of a1!.entries()) {
    const noise = new Set<string>();
    for (const [p, q] of [[x, a2![i]!], [b1![i]!, b2![i]!]] as const) {
      const d: { at: string; a: string; b: string }[] = [];
      walk(p.seen, q.seen, "", d);
      for (const e of d) noise.add(e.at);
    }
    const d: { at: string; a: string; b: string }[] = [];
    walk(x.seen, b1![i]!.seen, "", d);
    const real = d.filter((e) => !noise.has(e.at));
    if (d.length > real.length) noisy.push(x.key);
    if (real.length === 0) continue;
    differ++;
    console.log(`\n${x.key}  ${JSON.stringify(x.code.slice(0, 200))}`);
    for (const e of real) console.log(`  ${e.at}\n    - ${e.a.slice(0, 1_200)}\n    + ${e.b.slice(0, 1_200)}`);
  }
  console.log(`\n${a1!.length} captured, ${differ} differ, left out as noise: ${noisy.join(", ") || "none"}`);
  if (corpus !== undefined) {
    const [ca, cb] = (await Promise.all([run(oldBun, "old-c", ["--compile", corpus]), run(newBun, "new-c", ["--compile", corpus])])).map((t) => t.split("\n"));
    const lines = readFileSync(corpus, "utf8").split("\n").filter((l) => l.length > 0);
    let n = 0;
    for (const [i, l] of lines.entries()) {
      if (ca![i] === cb![i]) continue;
      if (++n <= 40) console.log(`\ncompile ${i}  ${JSON.stringify((JSON.parse(l) as { code: string }).code.slice(0, 200))}\n    - ${ca![i]}\n    + ${cb![i]}`);
    }
    differ += n;
    console.log(`\n${lines.length} snippets compiled, ${n} differ`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(differ > 0 ? 1 : 0);

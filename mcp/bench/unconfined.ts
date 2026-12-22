/**
 * Stands where `confine.ts` does, for the profiler alone: execs the child with
 * no confinement and Bun's CPU profiler on, because a confined child can write
 * no profile. Only `profile.ts` names it; nothing in `src/` can.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";

const cstr = (s: string): Buffer => Buffer.from(`${s}\0`);
const child = process.argv.slice(process.argv.indexOf("bun", 2) + 1);
const bufs = [process.execPath, "--cpu-prof", `--cpu-prof-dir=${process.env["TMPDIR"]}`, "--cpu-prof-interval=250", ...child].map(cstr);
const vec = new BigUint64Array(bufs.length + 1);
bufs.forEach((b, i) => (vec[i] = BigInt(ptr(b))));
dlopen("libc.so.6", { execv: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } }).symbols.execv(ptr(bufs[0]!), ptr(vec));
process.exit(1);

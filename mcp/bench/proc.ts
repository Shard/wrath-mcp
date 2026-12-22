/** What a process has cost, read from outside it, so a compiled or minified build is measured as the source is (Linux). */

import { readdirSync, readFileSync } from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

const libc = dlopen("libc.so.6", { clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });

/** CPU milliseconds a process has used, every thread it ever had counted, to the nanosecond: its CPU clock (`clock_getcpuclockid(3)`). */
export function cpuMs(pid: number): number {
  const ts = new BigInt64Array(2);
  if (libc.symbols.clock_gettime((~pid << 3) | 2, ptr(ts)) !== 0) throw new Error(`no CPU clock for pid ${pid}`);
  return Number(ts[0]!) * 1e3 + Number(ts[1]!) / 1e6;
}

/** Resident memory in MiB: all of it, and what is this process's alone (a binary's file pages are shared by every process running it). */
export function memoryMb(pid: number): { rss: number; own: number } {
  const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
  const kb = (k: string): number => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0);
  return { rss: kb("Rss") / 1024, own: (kb("Private_Clean") + kb("Private_Dirty")) / 1024 };
}

/** The processes `pid` started that still run. */
export function childrenOf(pid: number): number[] {
  return readdirSync(`/proc/${pid}/task`).flatMap((t) => {
    try {
      return readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim().split(" ").filter(Boolean).map(Number);
    } catch {
      return [];
    }
  });
}

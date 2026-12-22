/**
 * How the stack starts its own processes: the sandbox child behind its
 * confinement, and a hosted gateway's local worker.
 *
 * Run from source, each is `bun <file>`, by the path of a sibling `.ts`. The
 * standalone executable (`exe.ts`) has no such files: it starts itself again
 * with a role as its first argument. Which of the two holds is said once, at
 * start, by the executable (`launchFrom`), never guessed from a path, and
 * nothing in the environment can change it.
 */

/** The executable's internal roles, as its first argument. */
export const ROLE = { confine: "sandbox-confine", child: "sandbox-child", worker: "hosted-worker" } as const;

let executable: string | undefined;

/** Start every process of the stack from this standalone executable from now on; undefined goes back to source. */
export function launchFrom(path: string | undefined): void {
  executable = path;
}

/** The sandbox child behind its wrapper: `flags` are the wrapper's (`confine.ts`). */
export function sandboxCommand(o: { confinePath: string; flags: readonly string[]; entryPath: string; ownEntry: boolean }): string[] {
  if (executable === undefined) return ["bun", "--env-file=/dev/null", o.confinePath, ...o.flags, "bun", "--env-file=/dev/null", o.entryPath];
  // A harness's child entry is source the executable does not hold; running its own instead would drop the harness's extension without a word.
  if (o.ownEntry) throw new Error("the standalone executable runs only its own sandbox child; a child entry of your own needs the stack from source");
  return [executable, ROLE.confine, ...o.flags, ROLE.child];
}

/** A hosted worker listening on a loopback port of its choice. */
export function workerCommand(entry: string, ownEntry: boolean): string[] {
  const args = ["--host", "127.0.0.1", "--port", "0"];
  if (executable === undefined || ownEntry) return [process.execPath, "--no-env-file", entry, ...args];
  return [executable, ROLE.worker, ...args];
}

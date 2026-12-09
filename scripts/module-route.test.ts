/**
 * The drop guard's verdict on a walked route, compiled and run.
 * `module/src/WbRoute.h` holds it as arithmetic with no AzerothCore type in
 * it: which segment of a polyline is a ledge, what the guard does with one,
 * and the z each route point is judged and walked at. The module reads the
 * world and hands the numbers in. The checks are `module/test/route.cpp`,
 * invented routes shaped like the ones that earned each rule. Beside it,
 * `module/src/WbWalk.h` holds the walker's clock and drift guard, checked by
 * `module/test/walk.cpp`: a world stall delays a walk and never ends it. And
 * `module/src/WbCar.h` measures how far a character is from a transport's
 * car, to its model's bounds rather than its anchor, checked by
 * `module/test/car.cpp`. And `module/src/WbSwim.h` judges a swim through open
 * water: whether a body swims, whether a point lies under the surface, which
 * route points are crossed at the surface and where the walker holds the body
 * over them, which legs a move through water takes, which leg's refusal it
 * answers with and how far a straight swim line is clear, checked by
 * `module/test/swim.cpp`. And `module/src/WbDoor.h` picks the way round a
 * shut door-type object standing in the open (a boss's ice block), never one
 * the door test refuses, checked by
 * `module/test/door.cpp`.
 *
 * The module proper builds only inside an AzerothCore tree, so this is one of
 * the few pieces of it a checkout compiles (module-bounds.test.ts has the
 * others). Skipped, visibly, where there is no C++ compiler.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const compiler = Bun.which("c++") ?? Bun.which("g++") ?? Bun.which("clang++");

/** Compile `module/test/<name>.cpp` against `module/src` and run it: it prints `ok` and exits 0 when every check holds. */
async function buildAndRun(name: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `wb-${name}-`));
  try {
    const bin = join(dir, name);
    const build = Bun.spawn(
      [compiler!, "-std=c++20", "-Wall", "-Wextra", "-Werror", "-I", join(root, "module", "src"), join(root, "module", "test", `${name}.cpp`), "-o", bin],
      { stdout: "pipe", stderr: "pipe" },
    );
    const buildErr = await new Response(build.stderr).text();
    expect({ code: await build.exited, stderr: buildErr }).toEqual({ code: 0, stderr: "" });

    const run = Bun.spawn([bin], { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(run.stdout).text();
    expect({ code: await run.exited, out }).toEqual({ code: 0, out: "ok\n" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(compiler === null)("the drop guard's verdict holds: stairs pass, walls and sustained steep slopes are refused, at the client's 50 degrees", () => buildAndRun("route"), 60_000);

test.skipIf(compiler === null)("a world stall delays a walk and never ends it: the walker's step is capped inside the drift guard", () => buildAndRun("walk"), 60_000);

test.skipIf(compiler === null)("a transport's range is measured to its car's model bounds: a lift anchored 250y from its deck is in range beside the deck", () => buildAndRun("car"), 60_000);

test.skipIf(compiler === null)("a swim through open water: the core's swim test, the surface hold, the points crossed at the surface, the legs a move takes and the refusal it answers with, a line clear to the last sample in the water", () => buildAndRun("swim"), 60_000);

test.skipIf(compiler === null)("a shut door-type object on open floor is walked round, a door shut across a doorway is not: the way back through the doorway fails the door test, along the body's sides too, and no way runs through another shut door", () => buildAndRun("door"), 60_000);

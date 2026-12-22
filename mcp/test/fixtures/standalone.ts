/**
 * A preload that runs the suite's sandboxes and hosted workers out of a built
 * executable (`scripts/build-exe.ts`) instead of the source, so the same
 * assertions prove the same confinement of it:
 *
 *   bun scripts/build-exe.ts --outfile /tmp/wrath-mcp
 *   WRATH_MCP_EXE=/tmp/wrath-mcp bun test --preload ./mcp/test/fixtures/standalone.ts mcp/test
 */

import { launchFrom } from "../../src/launch";

const exe = process.env["WRATH_MCP_EXE"];
if (exe === undefined) throw new Error("WRATH_MCP_EXE names no executable");
launchFrom(exe);

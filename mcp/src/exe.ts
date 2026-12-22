/**
 * The entry of the standalone executable (`scripts/build-exe.ts`): the MCP
 * server, the hosted gateway, the grants command and the stack's own child
 * processes in one file, told apart by the first argument.
 *
 *   wrath-mcp [<flags of main.ts>]        the MCP server over stdio
 *   wrath-mcp gateway <flags>             `hosted/gateway-main.ts`
 *   wrath-mcp grants <command>            `hosted/grants-cli.ts`
 *   wrath-mcp licences                    the notices of what is built in
 *
 * Each role loads its own modules and no other's: the wrapper that confines
 * the child must stay small, and the child reads its environment as it loads.
 * Not an entry to run from source: it starts its children from its own binary.
 */

import { launchFrom, ROLE } from "./launch";

/** Set by the build to the licence notices of everything in the bundle; absent in source. */
declare const WRATH_MCP_NOTICES: string;

const [role, ...rest] = process.argv.slice(2);

async function run(): Promise<void> {
  launchFrom(process.execPath);
  switch (role) {
    case ROLE.confine: {
      const { confineMain } = await import("./sandbox/confine");
      return confineMain(rest, { standalone: true });
    }
    case ROLE.child: {
      const { routeStandaloneImports } = await import("./sandbox/standalone-modules");
      const { startSandboxChild } = await import("./sandbox/child");
      return startSandboxChild([], { routeImports: routeStandaloneImports });
    }
    case ROLE.worker:
      return (await import("./hosted/worker")).workerMain(rest);
    case "gateway":
      return (await import("./hosted/gateway-main")).gatewayMain(rest);
    case "grants":
      return (await import("./hosted/grants-cli")).grantsMain(rest);
    case "licences":
      return void process.stdout.write(WRATH_MCP_NOTICES);
    default:
      return (await import("./main")).main(process.argv.slice(2));
  }
}

void run();

/**
 * The packages a snippet can import by name from the source tree, for a child
 * whose code is built into the executable and has no `node_modules` beside
 * it: the very modules the child itself runs on.
 *
 * Bun asks no plugin about a bare name imported from inside an executable,
 * so a snippet's own literal `import("zod")` is routed to the plugin's
 * namespace (`routeStandaloneImports`). A workspace file is not a snippet and
 * is left alone: it finds neither package from source, and finds neither here.
 */

import * as sdk from "@wrathbench/sdk";
import * as zod from "zod";

const MODULES: Readonly<Record<string, object>> = { "@wrathbench/sdk": sdk, zod };
const NAMESPACE = "standalone";

Bun.plugin({
  name: "standalone-modules",
  setup(build) {
    build.onResolve({ filter: /.*/, namespace: NAMESPACE }, (args) => ({ path: args.path, namespace: NAMESPACE }));
    build.onLoad({ filter: /.*/, namespace: NAMESPACE }, (args) => ({ exports: { ...MODULES[args.path] }, loader: "object" }));
  },
});

/** A snippet's compiled body with its literal imports of those packages routed to them. */
export function routeStandaloneImports(js: string): string {
  return js.replace(/(?<![\w$.])import\s*\(\s*(["'])(@wrathbench\/sdk|zod)\1/g, (_, q: string, name: string) => `import(${q}${NAMESPACE}:${name}${q}`);
}

#!/usr/bin/env bun
/**
 * Build the standalone executable: the MCP server, the hosted gateway, the
 * grants command and the confined sandbox child in one file, Bun included
 * (`mcp/src/exe.ts`).
 *
 *   bun scripts/build-exe.ts [--outfile dist/wrath-mcp] [--target bun-linux-x64] [--no-bytecode] [--minify]
 *
 * `--minify` shortens whitespace and syntax and never names: a snippet can
 * read a function's name and source, and an error names its class.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const API_MD = join(ROOT, "sdk", "API.md");

/** The licences of what the bundle holds: the stack's own and each bundled dependency's. Bun's are named, not copied. */
export function notices(): string {
  const zod = dirname(Bun.resolveSync("zod/package.json", join(ROOT, "sdk")));
  const part = (title: string, text: string): string => `== ${title}\n\n${text.trim()}\n`;
  return [
    part("wrath-mcp", readFileSync(join(ROOT, "LICENSE"), "utf8")),
    part("zod", readFileSync(join(zod, "LICENSE"), "utf8")),
    part(
      `Bun ${Bun.version}`,
      `This executable contains the Bun runtime (MIT), which statically links JavaScriptCore and other libraries, some under the LGPL-2.\nTheir licences, sources and how to relink: https://github.com/oven-sh/bun/blob/bun-v${Bun.version}/LICENSE.md`,
    ),
  ].join("\n");
}

export interface BuildOptions {
  outfile: string;
  /** Another platform's Bun, `bun-darwin-arm64` say; absent, this one's. */
  target?: string;
  bytecode?: boolean;
  minify?: boolean;
}

export async function buildExecutable(o: BuildOptions): Promise<void> {
  mkdirSync(dirname(resolve(o.outfile)), { recursive: true });
  const built = await Bun.build({
    entrypoints: [join(ROOT, "mcp", "src", "exe.ts")],
    target: "bun",
    // ESM: the default for bytecode is CommonJS, which has no top-level await.
    ...(o.bytecode !== false ? { bytecode: true, format: "esm" as const } : {}),
    minify: o.minify === true ? { whitespace: true, syntax: true, identifiers: false } : false,
    define: { WRATH_MCP_NOTICES: JSON.stringify(notices()) },
    // The reference keeps its name: the child hands its path to the model.
    naming: { asset: "[name].[ext]" },
    compile: {
      outfile: resolve(o.outfile),
      ...(o.target !== undefined ? { target: o.target as Bun.Build.CompileTarget } : {}),
      // A `.env` could carry the port secret into the child, and a `bunfig.toml` preload would run in the wrapper before it confines anything.
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
    plugins: [
      {
        name: "embed-reference",
        setup(build) {
          // `sdk/src/reference.ts` names API.md by its place in the source tree; in the executable it is a file inside the binary.
          build.onLoad({ filter: /[\\/]sdk[\\/]src[\\/]reference\.ts$/ }, () => {
            if (!existsSync(API_MD)) throw new Error(`${API_MD} is missing`);
            return { loader: "ts", contents: `import path from "../API.md" with { type: "file" };\nexport const API_MD_PATH: string = path;\n` };
          });
        },
      },
    ],
  });
  if (!built.success) throw new AggregateError(built.logs, "the build failed");
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const outfile = flag("outfile") ?? join(ROOT, "dist", "wrath-mcp");
  const target = flag("target");
  await buildExecutable({ outfile, ...(target !== undefined ? { target } : {}), bytecode: !argv.includes("--no-bytecode"), minify: argv.includes("--minify") });
  console.log(outfile);
}

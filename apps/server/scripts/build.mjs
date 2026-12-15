// Bundles the server into dist/main.mjs, the Sentry start-up into
// dist/instrument.mjs (loaded first with node --import), and the operator
// command into dist/cli.mjs. npm dependencies stay external (they are
// installed in the image), @sentry/node too: its tracing hooks into packages
// such as pg as they load, which does not work from inside a bundle. The
// workspace package (@backup/shared) is bundled.
import { build } from "esbuild";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
// @meldgrove/ui is a root devDependency, not one of the server's: esbuild
// bundles @meldgrove/ui/updates/server, and the image's production install
// leaves out the package and its React peers.
const external = Object.keys(pkg.dependencies).filter((name) => !name.startsWith("@backup/"));

await rm(path.join(root, "dist"), { recursive: true, force: true });
await build({
  entryPoints: {
    main: path.join(root, "src/main.ts"),
    instrument: path.join(root, "src/instrument.ts"),
    cli: path.join(root, "src/cli.ts"),
  },
  outdir: path.join(root, "dist"),
  outExtension: { ".js": ".mjs" },
  // One copy of shared code for the entry points.
  splitting: true,
  chunkNames: "chunks/[name]-[hash]",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  external,
  sourcemap: true,
  legalComments: "none",
  logLevel: "info",
  // Some dependencies still call require(); give the ESM bundle one.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});

import { defineConfig } from "tsup";
import { lazyFflate } from "./scripts/lazy-fflate.mjs";

export default defineConfig({
  entry: ["src/index.ts", "src/slim.ts"],
  format: ["cjs", "esm"],
  dts: {
    entry: "src/index.ts",
    compilerOptions: {
      composite: false,
    },
  },
  splitting: true,
  sourcemap: false,
  clean: true,
  minify: "terser",
  terserOptions: {
    mangle: true,
    compress: true,
  },
  // Core is a private TS-source workspace package — inline it so the
  // published artifact stays self-contained (nothing to install from npm).
  // web-vitals is inlined too: its per-metric modules are ESM-only, and a
  // require() of its subpaths breaks resolvers that predate package exports
  // (Jest 27 and older).
  // So is fflate, for the page to evaluate only when it has to compress.
  noExternal: ["@groundcover/rum-core", /^web-vitals(\/|$)/, /^fflate(\/|$)/],
  esbuildPlugins: [lazyFflate],
  treeshake: true,
  tsconfig: "./tsconfig.json",
});

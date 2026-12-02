import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["cjs", "esm"],
  dts: {
    entry: "src/index.ts",
    compilerOptions: {
      composite: false,
    },
  },
  splitting: false,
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
  noExternal: ["@groundcover/rum-core", /^web-vitals(\/|$)/],
  treeshake: true,
  tsconfig: "./tsconfig.json",
});

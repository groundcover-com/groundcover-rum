// fflate builds its lookup tables as it loads: the largest part of evaluating
// the SDK's bundle. The page needs them only when it has to compress by itself
// (a send as the page is hidden, or no Web Worker), so this plugin inlines
// fflate behind functions that load it on their first call.

const LAZY = "lazy-fflate";
const USED_EXPORTS = ["gzipSync", "strToU8"];

/** @type {import("esbuild").Plugin} */
export const lazyFflate = {
  name: LAZY,
  setup(build) {
    const resolveDir = process.cwd();

    build.onResolve({ filter: /^fflate$/ }, () => ({ path: "functions", namespace: LAZY }));
    build.onResolve({ filter: /^used-exports$/, namespace: LAZY }, ({ path }) => ({
      path,
      namespace: LAZY,
    }));

    build.onLoad({ filter: /^functions$/, namespace: LAZY }, () => ({
      resolveDir,
      // esbuild evaluates a module reached only through require() on that call.
      contents: USED_EXPORTS.map(
        (name) =>
          `export const ${name} = (...args) => require("used-exports").${name}(...args);`,
      ).join("\n"),
    }));
    build.onLoad({ filter: /^used-exports$/, namespace: LAZY }, () => ({
      resolveDir,
      // Named: "fflate" itself resolves to its Node build here.
      contents: `export { ${USED_EXPORTS.join(", ")} } from "fflate/browser";`,
    }));
  },
};

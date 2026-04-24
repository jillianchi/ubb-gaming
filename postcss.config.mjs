import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const appNodeModules = path.join(projectRoot, "node_modules");
const tailwindPkg = path.join(appNodeModules, "tailwindcss");

/**
 * @tailwindcss/node uses enhanced-resolve; context can be the *parent* folder of
 * this app when the workspace cwd is wrong, so it never sees `./node_modules`.
 * Tailwind reads `globalThis.__tw_resolve` first — use static paths (no dynamic
 * `require.resolve(request)`) so Turbopack does not warn.
 * @see node_modules/@tailwindcss/node (Wr / __tw_resolve)
 */
if (typeof globalThis !== "undefined") {
  const prev = globalThis.__tw_resolve;
  globalThis.__tw_resolve = (request, context) => {
    if (request === "tailwindcss") {
      return path.join(tailwindPkg, "index.css");
    }
    if (request.startsWith("tailwindcss/")) {
      return path.join(tailwindPkg, request.slice("tailwindcss/".length));
    }
    if (typeof prev === "function") {
      return prev(request, context);
    }
    return null;
  };
}

const config = {
  plugins: {
    /** `base` fixes file scanning; __tw_resolve fixes module resolution. */
    "@tailwindcss/postcss": { base: projectRoot },
  },
};

export default config;

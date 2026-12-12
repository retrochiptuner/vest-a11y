import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The frontend imports the off-chain package from `../off-chain` in dev, so the
// dev server must be allowed to read one directory up. Keep the app on one
// origin and open it at http://127.0.0.1:5173.
//
// Mesh SDK uses a few Node.js APIs (Buffer, crypto.pbkdf2Sync, process) even in
// the browser; nodePolyfills supplies them for both the dev server and the
// production bundle, as recommended by Mesh's browser guide.
//
// `dedupe` matters because `vest-a11y-off-chain` is linked from ../off-chain:
// without it, its imports of Mesh resolve to a second copy under
// off-chain/node_modules, and the polyfill shims injected there are resolved
// from the wrong node_modules.
// Koios serves no CORS header to browser origins other than its own site, so a
// direct call from http://127.0.0.1:5173 is blocked. The dev (and preview)
// server proxies a same-origin `/koios/<network>/...` path instead, which also
// keeps working with no API key. A static deploy needs the same reverse proxy,
// or a Blockfrost key.
const koiosProxy = (target: string) => ({
  target,
  changeOrigin: true,
  rewrite: (path: string) => path.replace(/^\/koios\/[^/]+/, ""),
});

const proxy = {
  "/koios/preprod": koiosProxy("https://preprod.koios.rest"),
  "/koios/preview": koiosProxy("https://preview.koios.rest"),
  "/koios/mainnet": koiosProxy("https://api.koios.rest"),
};

export default defineConfig({
  plugins: [
    nodePolyfills({
      include: ["buffer", "crypto", "events", "process", "stream", "util"],
      globals: { Buffer: true, global: true, process: true },
      protocolImports: true,
    }),
  ],
  resolve: {
    dedupe: [
      "@meshsdk/core",
      "@meshsdk/common",
      "@meshsdk/core-cst",
      "@meshsdk/provider",
      "@meshsdk/transaction",
      "@meshsdk/wallet",
      "@contracts-library/meshjs",
    ],
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    fs: { allow: [".."] },
    proxy,
  },
  preview: { proxy },
  build: {
    target: "es2022",
  },
  optimizeDeps: {
    include: ["@meshsdk/core"],
  },
});

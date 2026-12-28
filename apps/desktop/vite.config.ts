import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/** Must match the fallback in `src/lib/web/boot.ts`. */
const DEFAULT_WEB_CLOUD_ENDPOINT = "https://api.cloud.suneiro.com";

/**
 * Web builds only: a Content-Security-Policy `<meta>` tag, because Ploy static
 * hosting cannot send response headers (docs/WEB.md). `connect-src` allows the
 * Suneiro Cloud endpoint this build talks to and the GitHub API. A meta CSP
 * cannot express `frame-ancestors`. Dev servers are left alone (HMR needs
 * inline scripts and websockets).
 */
function webCspPlugin(endpoint: string): Plugin {
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    `connect-src 'self' ${new URL(endpoint).origin} https://api.github.com`,
    "img-src 'self' data: blob: https:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
  return {
    name: "suneiro-web-csp",
    apply: "build",
    transformIndexHtml: () => [
      { tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: csp }, injectTo: "head-prepend" },
      { tag: "meta", attrs: { name: "referrer", content: "no-referrer" }, injectTo: "head-prepend" },
    ],
  };
}

// `--mode web` builds the browser app (cloud tasks only) into dist-web/, so
// it never overwrites the Tauri frontend in dist/ (see docs/WEB.md).
export default defineConfig(({ mode }) => {
  const web = mode === "web";
  // Servers of the tests only answer ssrLoadModule, and many run at once. They prepare no dependencies, which it never
  // uses: in the one node_modules/.vite that made a start fail now and then (ENOTEMPTY). Nor do they listen on Vite's
  // websocket port: after a failed start nobody could close that, and the test file never ended.
  const test = !!process.env.NODE_TEST_CONTEXT;
  const endpoint = loadEnv(mode, process.cwd(), "VITE_").VITE_SUNEIRO_CLOUD_ENDPOINT || DEFAULT_WEB_CLOUD_ENDPOINT;
  return {
    plugins: [react(), tailwindcss(), ...(web ? [webCspPlugin(endpoint)] : [])],
    clearScreen: false,
    ...(test ? { optimizeDeps: { disabled: true } } : {}),
    server: { port: web ? 1421 : 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] }, ...(test ? { ws: false as const } : {}) },
    build: web ? { target: "es2022", sourcemap: false, outDir: "dist-web" } : { target: "safari16", sourcemap: false },
  };
});

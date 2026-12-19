import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// `--mode web` builds the browser app (cloud tasks only) into dist-web/, so
// it never overwrites the Tauri frontend in dist/ (see docs/WEB.md).
export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: { port: mode === "web" ? 1421 : 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  build: mode === "web" ? { target: "es2022", sourcemap: false, outDir: "dist-web" } : { target: "safari16", sourcemap: false },
}));

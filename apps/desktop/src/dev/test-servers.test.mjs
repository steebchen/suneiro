import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

test("a test's server writes no dependency cache and listens on no port, so those that run at once have nothing to clash over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "suneiro-vite-"));
  const cacheDir = join(dir, "cache");
  try {
    for (const mode of ["web", "development"]) {
      const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), mode, cacheDir, logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
      await server.ssrLoadModule("/src/lib/plans.ts");
      assert.ok(!process.getActiveResourcesInfo().includes("TCPServerWrap"), mode);
      await server.close();
      assert.ok(!existsSync(cacheDir), mode);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

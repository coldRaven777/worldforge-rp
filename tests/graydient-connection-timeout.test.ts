import assert from "node:assert/strict";
import { fetchGraydientWorkflows } from "../src/providers/image.ts";

const originalFetch = globalThis.fetch;
let requestCount = 0;
globalThis.fetch = async (_url, options) => new Promise((_resolve, reject) => {
  requestCount += 1;
  const signal = options?.signal;
  if (!signal) throw new Error("Graydient workflow discovery must have a bounded timeout");
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

const keepAlive = setTimeout(() => {}, 25);
try {
  const result = await fetchGraydientWorkflows("test-only-placeholder", 1);
  assert.equal(result.source, "curated_catalog");
  assert.ok(result.error, "Timeout should be reported as a provider discovery error");
  assert.equal(requestCount, 1, "Do not try another endpoint after the shared timeout expires");
} finally {
  clearTimeout(keepAlive);
  globalThis.fetch = originalFetch;
}

console.log("✅ Graydient discovery timeout test passed");

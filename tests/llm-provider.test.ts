import assert from "node:assert/strict";
import { callLLM } from "../src/providers/llm.ts";

const originalFetch = globalThis.fetch;
let requestBody;
globalThis.fetch = async (_url, options) => {
  requestBody = JSON.parse(options.body);
  return new Response(JSON.stringify({ choices: [{ message: { content: "PONG" } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

try {
  const reply = await callLLM({
    config: {
      provider: "nanogpt",
      apiKey: "test-only-placeholder",
      model: "test/model",
      temperature: 0,
      maxTokens: 8,
    },
    messages: [{ role: "user", content: "PONG?" }],
    allowSmallMaxTokens: true,
  });
  assert.equal(reply, "PONG");
  assert.equal(requestBody.max_tokens, 8, "A connection check must retain its small output cap");

  globalThis.fetch = async (_url, options) => new Promise((_resolve, reject) => {
    const signal = options?.signal;
    if (!signal) throw new Error("A timed connection check must abort its upstream fetch");
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const keepAlive = setTimeout(() => {}, 20);
  try {
    await assert.rejects(callLLM({
      config: {
        provider: "nanogpt",
        apiKey: "test-only-placeholder",
        model: "test/model",
        temperature: 0,
        maxTokens: 8,
      },
      messages: [{ role: "user", content: "PONG?" }],
      allowSmallMaxTokens: true,
      timeoutMs: 1,
    }), (error: unknown) => error instanceof Error && error.name === "TimeoutError");
  } finally {
    clearTimeout(keepAlive);
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log("✅ LLM request-cap tests passed");

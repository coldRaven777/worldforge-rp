import assert from "node:assert/strict";
import { resolveConnectionTestKey, cooldownRemainingMs, isTrustedLocalOrigin } from "../src/providers/connection-test.ts";

const keys = { openRouterApiKey: "saved-openrouter", nanoGptApiKey: "saved-nanogpt", graydientApiKey: "saved-graydient" };
assert.equal(resolveConnectionTestKey("openrouter", "•••SET•••", keys), "saved-openrouter");
assert.equal(resolveConnectionTestKey("nanogpt", "temporary-test-key", keys), "temporary-test-key");
assert.equal(resolveConnectionTestKey("graydient", "", keys), "saved-graydient");
assert.equal(resolveConnectionTestKey("openrouter", "", { ...keys, openRouterApiKey: "" }), "", "An explicitly cleared configured key stays cleared");
assert.equal(resolveConnectionTestKey("unsupported", "", keys), "");
assert.equal(cooldownRemainingMs(1_000, 5_000, 15_000), 11_000);
assert.equal(cooldownRemainingMs(1_000, 16_000, 15_000), 0);
assert.equal(isTrustedLocalOrigin(undefined, "127.0.0.1:4321"), true, "Non-browser local tooling remains usable");
assert.equal(isTrustedLocalOrigin("http://127.0.0.1:4321", "127.0.0.1:4321"), true);
assert.equal(isTrustedLocalOrigin("https://attacker.example", "127.0.0.1:4321"), false);
assert.equal(isTrustedLocalOrigin("http://attacker.example:4321", "attacker.example:4321"), false, "Reject DNS-rebinding hostnames");
assert.equal(isTrustedLocalOrigin("null", "127.0.0.1:4321"), false);

console.log("✅ Connection-test key resolution tests passed");

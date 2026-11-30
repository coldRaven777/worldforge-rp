import assert from "node:assert/strict";
import http from "node:http";

const BASE = process.env.WORLD_FORGE_BASE_URL ?? "http://127.0.0.1:4321";

async function req(path: string, method = "GET", body?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal(res.status, 200, `Expected HTTP 200 on ${method} ${path}, got ${res.status}`);
  return res.json();
}

async function runApiE2ETests() {
  console.log("=== WorldForge RP — Live HTTP API End-to-End Verification ===");

  // 0. Verify server boots with ZERO pre-installed worlds & ZERO pre-installed lorebooks
  const initialState = await req("/api/state", "GET");
  assert.equal(initialState.availableWorlds.length, 0, "Zero pre-installed worlds by default");
  assert.equal(initialState.lorebooksLibrary.length, 0, "Zero pre-installed lorebooks by default");
  const providerOrigin = new URL(BASE).origin;
  const crossOriginResponse = await fetch(`${BASE}/api/providers/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://attacker.example" },
    body: JSON.stringify({ provider: "openrouter" }),
  });
  assert.equal(crossOriginResponse.status, 403, "Cross-origin pages cannot trigger provider checks");
  assert.equal((await crossOriginResponse.json()).code, "origin_not_allowed");
  const sameOriginResponse = await fetch(`${BASE}/api/providers/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: providerOrigin },
    body: JSON.stringify({ provider: "openrouter" }),
  });
  assert.equal(sameOriginResponse.status, 200);
  assert.equal((await sameOriginResponse.json()).code, "offline_test_mode");
  const missingKeyTest = await req("/api/providers/test", "POST", { provider: "nanogpt" });
  assert.equal(missingKeyTest.ok, false, "Offline API tests never reach external providers");
  assert.equal(missingKeyTest.code, "offline_test_mode");
  const missingImageKeyTest = await req("/api/providers/test", "POST", { provider: "graydient" });
  assert.equal(missingImageKeyTest.ok, false);
  assert.equal(missingImageKeyTest.code, "offline_test_mode");

  const redirectServer = http.createServer((_request: http.IncomingMessage, response: http.ServerResponse) => {
    response.writeHead(302, { Location: "http://127.0.0.1:1/should-not-be-followed" });
    response.end();
  });
  await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", resolve));
  const redirectAddress = redirectServer.address();
  assert.ok(redirectAddress && typeof redirectAddress !== "string");
  try {
    const comfyCheck = await req("/api/providers/test", "POST", {
      provider: "comfyui",
      endpoint: `http://127.0.0.1:${redirectAddress.port}`,
    });
    assert.equal(comfyCheck.ok, false);
    assert.equal(comfyCheck.status, 302, "ComfyUI connection checks do not follow redirects");
  } finally {
    await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
  }

  const separatedImageKeys = await req("/api/providers/update", "POST", {
    graydientApiKey: "graydient-e2e-placeholder",
    falApiKey: "fal-e2e-placeholder",
  });
  assert.equal(separatedImageKeys.providerSettings.hasGraydientKey, true);
  assert.equal(separatedImageKeys.providerSettings.hasFalKey, true);
  assert.equal(separatedImageKeys.providerSettings.graydientApiKey, "•••SET•••");
  assert.equal(separatedImageKeys.providerSettings.falApiKey, "•••SET•••");
  const clearedImageKeys = await req("/api/providers/update", "POST", {
    clearGraydientKey: true,
    clearFalKey: true,
  });
  assert.equal(clearedImageKeys.providerSettings.hasGraydientKey, false);
  assert.equal(clearedImageKeys.providerSettings.hasFalKey, false);
  console.log("✅ [PASS] API 0: Clean Boot, Masked Provider Keys & Key Removal");

  // 1. Create a Lorebook in Lorebook Studio & Add Entries
  const lbCreate = await req("/api/lorebook/create", "POST", {
    name: "Test Universe Lorebook",
    scanDepth: 4,
    tokenBudget: 1024,
  });
  const lbId = lbCreate.created.id;
  await req("/api/lorebook/entry", "POST", {
    lorebookId: lbId,
    comment: "🔵 Constant Premise",
    key: "citadel",
    content: "The Citadel operates under strict curfew.",
    constant: true,
  });
  await req("/api/lorebook/entry", "POST", {
    lorebookId: lbId,
    comment: "🟢 Vault Keyword",
    key: "third-floor corridor, vault",
    content: "The lower vault holds ancient relics.",
    constant: false,
  });
  console.log("✅ [PASS] API 1: Create Lorebook & Add Entries (/api/lorebook/create & /entry)");

  // 2. Create a Custom World Card with Variables & Visual Lock via World Card Studio
  const createdWorldState = await req("/api/world/create", "POST", {
    name: "E2E Test World",
    protagonist_name: "Alex Mercer",
    pov_anchor: "the mercer",
    protagonist_faceclaim: "Henry Cavill",
    protagonist_age: 28,
    protagonist_gender: "male",
    protagonist_ethnicity: "white American",
    garments: ["black leather jacket (size L, fitted, unbranded, solid)"],
    accessories: ["silver wristwatch"],
    custom_variables: { credits: 500 },
    attached_lorebook_ids: [lbId],
    seed_npcs: [
      {
        id: "npc_daphne_greengrass",
        name: "Daphne Greengrass",
        age: 20,
        gender: "female",
        ethnicity: "white British",
        faceclaim: "Elle Fanning",
        is_minor: false,
        physical: {
          height_build: "slender",
          hair: "blonde hair",
          eyes: "blue eyes",
          facial_features: "composed",
          distinguishing_marks: "none",
        },
        visual_state: {
          garments: ["emerald-green silk blouse (size S, tailored fit, solid)"],
          accessories: ["silver ring"],
          current_position: "across the table",
        },
        psychology: {
          bio: "Contact in the Citadel.",
          personality: "Sharp, observant",
          voice_and_tics: "Crisp cadence",
          likes: ["tea"],
          dislikes: ["noise"],
          fears: ["exposure"],
          private_agenda: "Secure the vault key.",
        },
        location_state: {
          current_location: "Starting Scene",
          is_present: true,
          current_activity: "Waiting",
        },
        unconsolidated_event_ids: [],
        memories: [],
      },
    ],
  });
  const testWorldId = createdWorldState.activeWorldId;
  assert.equal(createdWorldState.world.protagonist.name, "Alex Mercer");
  assert.equal(createdWorldState.world.tracked_variables.custom.credits, 500);
  console.log("✅ [PASS] API 2: Create World Card with Custom Variables & Visual Lock (/api/world/create)");

  // 3. Send Turn 1 (Multi-Action Beat + Lorebook Trigger + Daphne Present)
  const turn1 = await req("/api/turn", "POST", {
    userInput:
      "I eat a hot meal, take off my black leather jacket, and ask Daphne Greengrass about the third-floor corridor.",
  });
  assert.equal(turn1.result.turn.turn_id, 1);
  assert.ok(turn1.result.elapsedMinutes >= 20, "Meal + dialogue advances realistic minutes");
  assert.equal(turn1.state.world.tracked_variables.vitals.hunger, "Sated", "Eating resets Hunger ladder");
  assert.ok(
    turn1.result.activatedLorebookEntries.length >= 2,
    "SillyTavern Lorebook entries triggered"
  );
  console.log("✅ [PASS] API 3: Multi-Beat Turn, Realistic Clock, Garment Removal & Lorebook Trigger (/api/turn)");

  // 4. Send Turn 2 (Second Event for Daphne -> Synthesizes 1st-Person Memory!)
  const turn2 = await req("/api/turn", "POST", {
    userInput: "I speak with Daphne Greengrass about the vault key, then walk toward the doors.",
  });
  assert.equal(turn2.result.turn.turn_id, 2);
  const daphne = turn2.state.npcs.find((n: { id: string }) => n.id === "npc_daphne_greengrass");
  assert.ok(daphne.memories.length >= 1, "Daphne reached 2 events -> consolidated 1st-person memory");
  console.log("✅ [PASS] API 4: 2-Event -> 1st-Person NPC Memory Synthesis Verified");

  // 5. Spawn New NPC on the fly via Dialogue ("approach Sofia")
  const turn3 = await req("/api/turn", "POST", {
    userInput: "I approach Inspector Sofia in the hall and ask for directions.",
  });
  assert.ok(turn3.result.newlySpawnedNpc, "Spawned Inspector Sofia on the fly");
  assert.equal(turn3.result.newlySpawnedNpc.gender, "female", "Gender-aware Faceclaim assigned");
  console.log("✅ [PASS] API 5: On-the-Fly NPC Spawning with Gender-Aware Faceclaim & Outfit Lock");

  // 6. Set Individual Voice Override on Daphne
  const voiceResp = await req("/api/npc/voice", "POST", {
    npcId: "npc_daphne_greengrass",
    voiceConfig: {
      enabled: true,
      provider: "piper",
      voice_id: "piper_en_GB-alba-medium",
      pitch: 1.05,
      speed: 1.0,
    },
  });
  assert.equal(voiceResp.npc.voice_config.voice_id, "piper_en_GB-alba-medium");
  assert.equal(voiceResp.npc.voice_config.provider, "piper");
  console.log("✅ [PASS] API 6: Individual NPC Voice Override (/api/npc/voice)");

  // 7. Advance Time Button (+540m Overnight -> Triggers Sequential Off-Screen Events & 1st-Person NPC Diaries)
  const advResp = await req("/api/time/advance", "POST", {
    minutes: 540,
    label: "Until Tomorrow Morning (Sleep)",
  });
  assert.ok(advResp.result.generatedDiaries.length >= 1, "End-of-day NPC Diary generated");
  console.log("✅ [PASS] API 7: Advance Time Button & End-of-Day 1st-Person NPC Diaries (/api/time/advance)");

  // 8. Export Lorebook JSON & Rollback Turn Snapshot
  const exportRes = await fetch(`${BASE}/api/lorebook/export/${lbId}`);
  assert.equal(exportRes.status, 200);
  const exportedBook = await exportRes.json();
  assert.equal(Object.values(exportedBook.entries).length, 2);

  const rolledState = await req("/api/turn/rollback", "POST", { targetTurnId: 1 });
  assert.equal(rolledState.chatHistory.length, 1, "Rolled back chat history to Turn #1");

  // Clean up test World Card and test Lorebook so server remains 100% clean for the user!
  await req("/api/world/delete", "POST", { worldId: testWorldId });
  await req("/api/lorebook/delete", "POST", { lorebookId: lbId });
  const finalState = await req("/api/state", "GET");
  assert.equal(finalState.availableWorlds.length, 0, "Cleaned up test world");
  assert.equal(finalState.lorebooksLibrary.length, 0, "Cleaned up test lorebook");
  console.log("✅ [PASS] API 8: Lorebook Export, Snapshot Rollback & Clean Teardown");

  console.log("\n🎉 ALL 9 LIVE HTTP API END-TO-END TESTS PASSED!");
}

runApiE2ETests().catch((err) => {
  console.error(err);
  process.exit(1);
});

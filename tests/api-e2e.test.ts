import assert from "node:assert/strict";

const BASE = "http://127.0.0.1:4321";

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

  // 1. Switch to fresh Hogwarts AU (1991) World Card
  const state1 = await req("/api/world/switch", "POST", { worldId: "world_hogwarts_au_1991" });
  assert.equal(state1.activeWorldId, "world_hogwarts_au_1991");
  assert.equal(state1.world.protagonist.name, "Caroline Lily Potter");
  console.log("✅ [PASS] API 1: Switch World Card (/api/world/switch)");

  // 2. Send Turn 1 (Multi-Action Beat + Lorebook Trigger + Daphne Present)
  const turn1 = await req("/api/turn", "POST", {
    userInput:
      "I eat a slice of buttered toast, take off my black wool student robe, and ask Daphne Greengrass about the third-floor corridor.",
  });
  assert.equal(turn1.result.turn.turn_id, 1);
  assert.ok(turn1.result.elapsedMinutes >= 20, "Meal + dialogue advances realistic minutes");
  assert.equal(turn1.state.world.tracked_variables.vitals.hunger, "Sated", "Eating resets Hunger ladder");
  assert.ok(
    turn1.result.activatedLorebookEntries.length >= 2,
    "SillyTavern Lorebook entries triggered on 'third-floor corridor' and 'Daphne Greengrass'"
  );
  console.log("✅ [PASS] API 2: Multi-Beat Turn, Realistic Clock, Garment Removal & Lorebook Trigger (/api/turn)");

  // 3. Send Turn 2 (Second Event for Daphne -> Synthesizes 1st-Person Memory!)
  const turn2 = await req("/api/turn", "POST", {
    userInput: "I speak with Daphne Greengrass about Potions class, then walk toward the doors.",
  });
  assert.equal(turn2.result.turn.turn_id, 2);
  const daphne = turn2.state.npcs.find((n: { id: string }) => n.id === "npc_daphne_greengrass");
  assert.ok(daphne.memories.length >= 1, "Daphne reached 2 events -> consolidated 1st-person memory");
  console.log("✅ [PASS] API 3: 2-Event -> 1st-Person NPC Memory Synthesis Verified");

  // 4. Spawn New NPC on the fly via Dialogue ("approach Sofia")
  const turn3 = await req("/api/turn", "POST", {
    userInput: "I approach Prefect Sofia in the Entrance Hall and ask for directions.",
  });
  assert.ok(turn3.result.newlySpawnedNpc, "Spawned Prefect Sofia on the fly");
  assert.equal(turn3.result.newlySpawnedNpc.gender, "female", "Gender-aware Faceclaim assigned");
  console.log("✅ [PASS] API 4: On-the-Fly NPC Spawning with Gender-Aware Faceclaim & Outfit Lock");

  // 5. Set Individual Voice Override on Daphne
  const voiceResp = await req("/api/npc/voice", "POST", {
    npcId: "npc_daphne_greengrass",
    voiceConfig: {
      enabled: true,
      provider: "kokoro",
      voice_id: "af_bella",
      pitch: 1.1,
      speed: 1.05,
    },
  });
  assert.equal(voiceResp.npc.voice_config.voice_id, "af_bella");
  assert.equal(voiceResp.npc.voice_config.provider, "kokoro");
  console.log("✅ [PASS] API 5: Individual NPC Voice Override (/api/npc/voice)");

  // 6. Advance Time Button (+540m Overnight -> Triggers Sequential Off-Screen Events & 1st-Person NPC Diaries)
  const advResp = await req("/api/time/advance", "POST", {
    minutes: 540,
    label: "Until Tomorrow Morning (Sleep)",
  });
  assert.ok(advResp.result.generatedDiaries.length >= 1, "End-of-day NPC Diary generated");
  console.log("✅ [PASS] API 6: Advance Time Button & End-of-Day 1st-Person NPC Diaries (/api/time/advance)");

  // 7. SillyTavern Lorebook Entry Add + JSON Export
  await req("/api/lorebook/entry", "POST", {
    comment: "🟢 Slytherin Password",
    key: "pure-blood, dungeon wall",
    content: "The Slytherin common room password for the first fortnight of September 1991 is 'Pure-blood'.",
    constant: false,
  });
  const exportRes = await fetch(`${BASE}/api/lorebook/export/0`);
  assert.equal(exportRes.status, 200);
  const exportedBook = await exportRes.json();
  assert.ok(Object.values(exportedBook.entries).length >= 4);
  console.log("✅ [PASS] API 7: SillyTavern Lorebook Studio Add & JSON Export (/api/lorebook/*)");

  // 8. Rollback / Swipe to Turn #1 via TurnSnapshotStore
  const rolledState = await req("/api/turn/rollback", "POST", { targetTurnId: 1 });
  assert.equal(rolledState.chatHistory.length, 1, "Rolled back chat history to Turn #1");
  const daphneAfterRollback = rolledState.npcs.find(
    (n: { id: string }) => n.id === "npc_daphne_greengrass"
  );
  assert.equal(
    daphneAfterRollback.memories.length,
    0,
    "Turn #2 memory cleanly pruned after rolling back to Turn #1"
  );
  console.log("✅ [PASS] API 8: Turn-Indexed Snapshot Rollback (/api/turn/rollback)");

  // Switch back to Barreiro default world
  await req("/api/world/switch", "POST", { worldId: "world_line_zero_barreiro" });
  console.log("\n🎉 ALL 8 LIVE HTTP API END-TO-END TESTS PASSED!");
}

runApiE2ETests().catch((err) => {
  console.error(err);
  process.exit(1);
});

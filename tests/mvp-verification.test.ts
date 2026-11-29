import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { WorldCard, WorldEvent } from "../src/types/index.ts";
import {
  buildPromptStack,
  formatCharacterVisualLine,
} from "../src/engine/prompt-builder.ts";
import {
  generateEndOfDayNpcDiaries,
  processEventsAndConsolidateMemories,
} from "../src/engine/memory-engine.ts";
import { TurnSnapshotStore } from "../src/engine/snapshot-store.ts";
import {
  enforceFaceclaimLock,
  enforceGarmentListSpecificity,
  sanitizeVitalsLadders,
} from "../src/engine/validators.ts";
import {
  evaluateLorebooksForTurn,
  exportSillyTavernLorebook,
  importSillyTavernLorebook,
} from "../src/engine/lorebook-engine.ts";
import { resolveNpcVoiceConfig } from "../src/providers/tts.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runTests() {
  console.log("=== WorldForge RP — End-to-End Engine & MVP Verification Suite ===");

  // 1. Test SillyTavern Lorebook Import, Evaluation (Constant, Keyword, Selective Logic, Recursion) & Export
  const rawBook = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../examples/lorebooks/hogwarts-1991.lorebook.json"), "utf-8")
  );
  const importedBook = importSillyTavernLorebook(rawBook);
  assert.equal(importedBook.name, "Hogwarts 1991 — Core World Lorebook");
  assert.equal(Object.keys(importedBook.entries).length, 3);

  const evalResult = evaluateLorebooksForTurn({
    lorebooks: [importedBook],
    recentMessages: ["We just arrived at Hogwarts."],
    currentInput: "I ask Daphne Greengrass what she heard about the third-floor corridor.",
    currentTurnCount: 1,
  });
  // Constant entry (100) + third-floor corridor (201) + Daphne/Greengrass (301) should all activate!
  assert.equal(evalResult.activated.length, 3, "Expected all 3 Hogwarts Lorebook entries to fire");
  const exportedJson = exportSillyTavernLorebook(importedBook);
  assert.ok(exportedJson.includes('"selectiveLogic": 0'), "Export preserves SillyTavern schema");
  console.log("✅ [PASS] 1. SillyTavern Lorebook Import, Keyword/Selective/Constant Activation & Export");

  // 2. Test Visual Lock & Qualitative Ladder Kill-Switch Validators
  const minorFace = enforceFaceclaimLock("Sophie Turner", undefined, true);
  assert.equal(minorFace, "Sophie Turner (younger)", "Minors must be tagged (younger)");
  const repairedGarments = enforceGarmentListSpecificity(
    ["checked shirt", "blue denim jeans (size M, regular fit)"],
    ["red-and-black flannel checked shirt (size M, regular fit)"]
  );
  assert.ok(
    repairedGarments[0].includes("red-and-black"),
    "Missing garment colour auto-restored from previous state"
  );
  const clampedVitals = sanitizeVitalsLadders(
    { hunger: "85% Hungry" as never, energy: "Tired" },
    {
      hunger: "Peckish",
      energy: "OK",
      hygiene: "Clean",
      bladder_bowel: "Fine",
      arousal: "Unaroused",
      health: "Healthy",
    }
  );
  assert.equal(clampedVitals.hunger, "Peckish", "Invalid numeric hunger rung rejected");
  assert.equal(clampedVitals.energy, "Tired", "Valid ladder rung accepted");
  console.log("✅ [PASS] 2. Visual Lock Faceclaim/Garment-Colour & Needs Ladder Validators");

  // 3. Test Presence-Gated Events & Exact 2-Event -> 1st-Person NPC Memory Consolidation (Onscreen + Offscreen)
  const worldBarreiro: WorldCard = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "../examples/worlds/worldline-zero-barreiro.world.json"),
      "utf-8"
    )
  );
  const npcs = structuredClone(worldBarreiro.seed_npcs);
  const kateryna = npcs.find((n) => n.id === "npc_kateryna_korolova")!;
  const maxim = npcs.find((n) => n.id === "npc_maxim")!;

  const events: WorldEvent[] = [
    {
      id: 123,
      turn_id: 1,
      branch_id: "main",
      scope: "onscreen",
      event_type: "conversation",
      content: "Kateryna spoke with the borges about the Kerr anomaly script.",
      present_npcs: ["npc_kateryna_korolova"],
      location: "Miguel's Garage Lab",
      ingame_date: "21-12-2010, 14:20",
    },
    {
      id: 124,
      turn_id: 2,
      branch_id: "main",
      scope: "offscreen",
      previous_event_id: 123,
      event_type: "offscreen_progression",
      content: "Kateryna picked up Alex and went to the Municipal Library to read and code.",
      present_npcs: ["npc_kateryna_korolova", "npc_alex_korolov"],
      location: "Municipal Library, Barreiro",
      ingame_date: "21-12-2010, 15:10",
    },
  ];

  const allEventsById = new Map<number, WorldEvent>(events.map((e) => [e.id, e]));
  const memConsolidation = await processEventsAndConsolidateMemories({
    turnId: 2,
    branchId: "main",
    newEvents: events,
    allEventsById,
    npcs,
    nextMemoryIdStart: 621,
    synthesizeMemory: async ({ npc, events: [e1, e2], nextMemoryId }) => ({
      id: nextMemoryId,
      npc_id: npc.id,
      created_at_turn_id: 2,
      branch_id: "main",
      source_event_ids: [e1.id, e2.id],
      content: `On the afternoon of 21-12-2010 I spoke with the borges about the Kerr script, and then I went to the library with Alex to code in peace.`,
      datetime: "21-12-2010 afternoon",
      tags: ["focused", "Kerr script", "Alex"],
    }),
  });

  assert.equal(memConsolidation.generatedMemories.length, 1, "Kateryna hit 2 events -> 1 memory");
  assert.equal(kateryna.memories.length, 1);
  assert.equal(kateryna.unconsolidated_event_ids.length, 0, "Kateryna's 2-event buffer cleared");
  assert.equal(maxim.memories.length, 0, "Anti-omniscience: Maxim was not present, has 0 memories");
  console.log("✅ [PASS] 3. Presence-Gated 2-Event -> 1st-Person Memory Consolidation & Anti-Omniscience");

  // 4. Test End-of-Day 1st-Person NPC Diaries
  const diaries = await generateEndOfDayNpcDiaries({
    npcs,
    ingameDatePrefix: "21-12-2010",
    turnId: 3,
    branchId: "main",
    generateDiary: async ({ npc, dayMemories, ingameDate, nextDiaryId }) => ({
      id: nextDiaryId,
      npc_id: npc.id,
      created_at_turn_id: 3,
      branch_id: "main",
      ingame_date: `${ingameDate}, 23:30`,
      mood: "Hopeful",
      title: "Diary of 21 Dec",
      content: `Dear Diary — ${dayMemories.map((m) => m.content).join(" ")}`,
      updated_private_agenda: "Deliver the finished solver tomorrow.",
      tags: ["diary"],
    }),
  });
  assert.equal(diaries.length, 1, "Kateryna wrote 1 end-of-day diary entry");
  assert.equal(
    kateryna.psychology.private_agenda,
    "Deliver the finished solver tomorrow.",
    "Diary reflection evolved Kateryna's private agenda"
  );
  console.log("✅ [PASS] 4. End-of-Day 1st-Person NPC Diaries & Private Agenda Evolution");

  // 5. Test Individual NPC Voice Override Resolution (Always English-locked for English RP)
  const katVoice = resolveNpcVoiceConfig(kateryna);
  assert.equal(katVoice.voice_id, "inworld_ashley");
  assert.ok(katVoice.pitch > 1.0, "Minor NPC gets appropriate higher pitch default");
  console.log("✅ [PASS] 5. Individual NPC Voice Override Resolution (English-Locked)");

  // 6. Test Turn-Indexed Immutable Snapshot Store (Rollback / Swipe Verification)
  const snapStore = new TurnSnapshotStore();
  snapStore.saveSnapshot({
    turnId: 1,
    branchId: "main",
    world: worldBarreiro,
    npcs: structuredClone(worldBarreiro.seed_npcs),
  });

  // Mutate world & NPCs at Turn 2, then rollback to Turn 1
  worldBarreiro.tracked_variables.ingame_datetime = "22-12-2010, 09:00";
  const rolled = snapStore.rollbackToTurn({
    targetTurnId: 1,
    branchId: "main",
    world: worldBarreiro,
    allEvents: events,
    chatHistory: [],
  });
  assert.equal(rolled.restoredWorld.tracked_variables.ingame_datetime, "21-12-2010, 14:20");
  assert.equal(rolled.restoredEvents.length, 1, "Turn 2 event pruned on rollback to Turn 1");
  console.log("✅ [PASS] 6. Turn-Indexed Immutable Snapshots (Swipe / Rollback State Integrity)");

  // 7. Test 9-Slot Prompt Stack Compiler Order
  kateryna.location_state.is_present = true;
  worldBarreiro.lorebooks = [importedBook];
  const stack = buildPromptStack({
    world: worldBarreiro,
    npcs,
    recentEvents: events,
    chatHistory: [],
    memoryQueryTags: ["Kerr"],
    orderedPlayerBeats: ["Step 1", "Step 2"],
    config: {
      systemPromptTemplate: "SYSTEM {{protagonist.name}} ({{protagonist.pov_anchor}})",
      postHistoryPromptTemplate: "POST_HISTORY {{protagonist.pov_anchor}}",
      authorsNote: "AUTHOR_NOTE_TEST",
      currentUserInput: "third-floor corridor",
    },
  });
  assert.ok(stack.cachedStaticPrefix.includes("SYSTEM Miguel Borges (the borges)"));
  assert.ok(stack.dynamicContext.includes("Kateryna Korolova"));
  assert.ok(stack.dynamicContext.includes("On the afternoon of 21-12-2010 I spoke with the borges"));
  assert.ok(stack.postHistoryContext.includes("AUTHOR_NOTE_TEST"));
  assert.ok(stack.postHistoryContext.includes("face: Brendan Fraser"));
  assert.ok(stack.postHistoryContext.includes("face: Sophie Turner (younger)"));
  assert.ok(stack.postHistoryContext.indexOf("AUTHOR_NOTE_TEST") < stack.postHistoryContext.indexOf("POST_HISTORY"));
  console.log("✅ [PASS] 7. 9-Slot Prompt Stack Compiler (KV-Cache Prefix + Segregated Memories + Visual Lock)");

  console.log("\n🎉 ALL 7 ENGINE & MVP VERIFICATION SUITES PASSED!");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

import type { NPCCard, NPCDiaryEntry, NPCMemory, WorldEvent } from "../types/index.ts";

export interface MemorySynthesizerFn {
  (params: {
    npc: NPCCard;
    events: [WorldEvent, WorldEvent];
    nextMemoryId: number;
    turnId?: number;
    branchId?: string;
  }): Promise<NPCMemory>;
}

export interface CoreMemoryRollupFn {
  (params: { npc: NPCCard; batchToCompress: NPCMemory[] }): Promise<string>;
}

export interface DiaryGeneratorFn {
  (params: {
    npc: NPCCard;
    dayMemories: NPCMemory[];
    ingameDate: string;
    nextDiaryId: number;
    turnId: number;
    branchId: string;
  }): Promise<NPCDiaryEntry>;
}

/**
 * Appends newly extracted turn events (BOTH `onscreen` AND `offscreen` autonomous background events!)
 * to ONLY the NPCs who were physically present (`event.present_npcs`).
 * Whenever an NPC accumulates 2 unconsolidated events, triggers the Memory Synthesizer to generate
 * a 1st-person subjective memory ("I...") and clears those 2 events from their queue.
 * Also supports Tier-1 Core Memory rollups every 10 memories and End-of-Day NPC Diary generation.
 */
export async function processEventsAndConsolidateMemories(params: {
  turnId?: number;
  branchId?: string;
  newEvents: WorldEvent[];
  allEventsById: Map<number, WorldEvent>;
  npcs: NPCCard[];
  nextMemoryIdStart: number;
  synthesizeMemory: MemorySynthesizerFn;
  rollupCoreMemory?: CoreMemoryRollupFn;
}): Promise<{
  updatedNpcs: NPCCard[];
  generatedMemories: NPCMemory[];
}> {
  const {
    turnId = 0,
    branchId = "main",
    newEvents,
    allEventsById,
    npcs,
    synthesizeMemory,
    rollupCoreMemory,
  } = params;
  let nextMemoryId = params.nextMemoryIdStart;
  const generatedMemories: NPCMemory[] = [];

  for (const ev of newEvents) {
    allEventsById.set(ev.id, ev);
  }

  for (const npc of npcs) {
    // Presence Gate: NPC receives any event (onscreen OR offscreen) where they were present
    for (const ev of newEvents) {
      const wasPresent = ev.present_npcs.some(
        (p) =>
          p.toLowerCase() === npc.id.toLowerCase() ||
          p.toLowerCase() === npc.name.toLowerCase()
      );
      if (wasPresent && !npc.unconsolidated_event_ids.includes(ev.id)) {
        npc.unconsolidated_event_ids.push(ev.id);
      }
    }

    // Every 2 events -> synthesize 1 subjective first-person NPC memory
    while (npc.unconsolidated_event_ids.length >= 2) {
      const [idA, idB] = npc.unconsolidated_event_ids.splice(0, 2);
      const evA = allEventsById.get(idA);
      const evB = allEventsById.get(idB);
      if (!evA || !evB) continue;

      const memory = await synthesizeMemory({
        npc,
        events: [evA, evB],
        nextMemoryId: nextMemoryId++,
        turnId,
        branchId,
      });

      npc.memories.push(memory);
      generatedMemories.push(memory);
    }

    // Tier-1 Core Rollup every 10 unconsolidated episodic memories
    if (rollupCoreMemory) {
      const unconsolidated = npc.memories.filter((m) => !m.consolidated_into_core);
      if (unconsolidated.length >= 10) {
        const batch = unconsolidated.slice(0, 10);
        const rollupBullet = await rollupCoreMemory({ npc, batchToCompress: batch });
        npc.core_memory_summary = [...(npc.core_memory_summary ?? []), rollupBullet];
        for (const m of batch) {
          m.consolidated_into_core = true;
        }
      }
    }
  }

  return {
    updatedNpcs: npcs,
    generatedMemories,
  };
}

/**
 * Generates End-of-Day 1st-Person Diary Entries for every active NPC who formed new memories today
 * (covering both on-screen interactions with the protagonist and off-screen personal life).
 */
export async function generateEndOfDayNpcDiaries(params: {
  npcs: NPCCard[];
  ingameDatePrefix: string; // e.g., "21-12-2010"
  turnId: number;
  branchId: string;
  generateDiary: DiaryGeneratorFn;
}): Promise<NPCDiaryEntry[]> {
  const { npcs, ingameDatePrefix, turnId, branchId, generateDiary } = params;
  const createdEntries: NPCDiaryEntry[] = [];
  let nextDiaryId = Date.now();

  for (const npc of npcs) {
    const todaysMemories = npc.memories.filter((m) => m.datetime.startsWith(ingameDatePrefix));
    if (todaysMemories.length === 0) continue;

    const entry = await generateDiary({
      npc,
      dayMemories: todaysMemories,
      ingameDate: ingameDatePrefix,
      nextDiaryId: nextDiaryId++,
      turnId,
      branchId,
    });

    npc.diary_entries = [...(npc.diary_entries ?? []), entry];
    if (entry.updated_private_agenda) {
      npc.psychology.private_agenda = entry.updated_private_agenda;
    }
    createdEntries.push(entry);
  }

  return createdEntries;
}

import { NPCCard, NPCMemory, WorldEvent } from "../types";

export interface MemorySynthesizerFn {
  (params: { npc: NPCCard; events: [WorldEvent, WorldEvent]; nextMemoryId: number }): Promise<NPCMemory>;
}

/**
 * Appends newly extracted turn events to ONLY the NPCs who were physically present (`event.present_npcs`).
 * Whenever an NPC accumulates 2 unconsolidated events, triggers the Memory Synthesizer to generate
 * a 1st-person subjective memory ("I...") and clears those 2 events from their queue.
 */
export async function processEventsAndConsolidateMemories(params: {
  newEvents: WorldEvent[];
  allEventsById: Map<number, WorldEvent>;
  npcs: NPCCard[];
  nextMemoryIdStart: number;
  synthesizeMemory: MemorySynthesizerFn;
}): Promise<{
  updatedNpcs: NPCCard[];
  generatedMemories: NPCMemory[];
}> {
  const { newEvents, allEventsById, npcs, synthesizeMemory } = params;
  let nextMemoryId = params.nextMemoryIdStart;
  const generatedMemories: NPCMemory[] = [];

  for (const ev of newEvents) {
    allEventsById.set(ev.id, ev);
  }

  for (const npc of npcs) {
    // Presence Gate: NPC only receives events where their ID or name is in `present_npcs`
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
      });

      npc.memories.push(memory);
      generatedMemories.push(memory);
    }
  }

  return {
    updatedNpcs: npcs,
    generatedMemories,
  };
}

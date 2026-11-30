import type { NPCCard } from "../types/index.ts";
import { enforceFaceclaimLock, enforceGarmentListSpecificity } from "./validators.ts";
import { resolveNpcVoiceConfig } from "../providers/tts.ts";

function createUniqueNpcId(name: string, existingIds: readonly string[]): string {
  const baseId = `npc_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
  const existing = new Set(existingIds);
  if (!existing.has(baseId)) return baseId;

  let suffix = 2;
  while (existing.has(`${baseId}_${suffix}`)) suffix += 1;
  return `${baseId}_${suffix}`;
}

export function buildNpcCardFromRawLlmObject(
  rawNpc: Record<string, unknown>,
  defaultLocation: string,
  defaultIsPresent: boolean,
  existingNpcIds: readonly string[] = []
): NPCCard {
  const name = String(rawNpc.name || "Character").trim();
  const age = Number(rawNpc.age || 30);
  const isMinor = age < 18;
  const gender = String(rawNpc.gender || "male").toLowerCase().includes("fem") ? "female" : "male";
  const isPresent = typeof rawNpc.is_present === "boolean" ? rawNpc.is_present : defaultIsPresent;
  const location = String(rawNpc.current_location || rawNpc.location || defaultLocation).trim();
  const faceclaim = String(rawNpc.faceclaim || "").trim() || (gender === "female" ? "Eva Green" : "Richard Armitage");

  const npc: NPCCard = {
    id: createUniqueNpcId(name, existingNpcIds),
    name,
    age,
    gender,
    ethnicity: String(rawNpc.ethnicity || "fair skin"),
    faceclaim: enforceFaceclaimLock(faceclaim, faceclaim, isMinor),
    is_minor: isMinor,
    physical: {
      height_build: String(
        rawNpc.height_build ||
          (gender === "female" ? "medium height, slender poised build" : "tall, broad-shouldered build")
      ),
      hair: String(rawNpc.hair || "dark-brown styled hair"),
      eyes: String(rawNpc.eyes || "expressive brown eyes"),
      facial_features: String(rawNpc.facial_features || "defined cheekbones, expressive brow, clear jawline"),
      distinguishing_marks: String(rawNpc.distinguishing_marks || "none"),
    },
    visual_state: {
      garments: enforceGarmentListSpecificity(
        Array.isArray(rawNpc.garments) ? rawNpc.garments.map(String) : [],
        ["dark tailored coat and fitted shirt"]
      ),
      accessories: Array.isArray(rawNpc.accessories) ? rawNpc.accessories.map(String) : [],
      current_position: String(rawNpc.current_position || `at ${location}`),
    },
    psychology: {
      bio: String(rawNpc.bio || `Character in ${location}.`),
      personality: String(rawNpc.personality || "In-character, reactive, driven by personal motives"),
      voice_and_tics: String(rawNpc.voice_and_tics || "Natural expressive cadence"),
      likes: [],
      dislikes: [],
      fears: [],
      private_agenda: String(rawNpc.private_agenda || `Pursue objectives at ${location}.`),
      agenda_progress_steps: [],
    },
    location_state: {
      current_location: location,
      is_present: isPresent,
      current_activity: String(rawNpc.current_position || rawNpc.private_agenda || `At ${location}`),
    },
    unconsolidated_event_ids: [],
    memories: [],
    diary_entries: [],
    core_memory_summary: [],
  };
  npc.voice_config = resolveNpcVoiceConfig(npc);
  return npc;
}

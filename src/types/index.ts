export type TimeMode = "live" | "montage";

export const HUNGER_RUNGS = ["Sated", "Full", "Peckish", "Hungry", "Ravenous", "Starving"] as const;
export const ENERGY_RUNGS = ["Rested", "OK", "Tired", "Weary", "Collapsing"] as const;
export const HYGIENE_RUNGS = ["Fresh", "Clean", "OK", "Sweaty", "Filthy"] as const;
export const BLADDER_RUNGS = ["Fine", "Need", "Urgent", "Emergency"] as const;
export const AROUSAL_RUNGS = ["Unaroused", "Curious", "Receptive", "Aching"] as const;

export type HungerRung = (typeof HUNGER_RUNGS)[number];
export type EnergyRung = (typeof ENERGY_RUNGS)[number];
export type HygieneRung = (typeof HYGIENE_RUNGS)[number];
export type BladderRung = (typeof BLADDER_RUNGS)[number];
export type ArousalRung = (typeof AROUSAL_RUNGS)[number];
export type HealthRung = "Healthy" | "Sore" | string; // e.g., "Injured/Ill (sprained ankle)" | "Critical"

export interface VitalsLadders {
  hunger: HungerRung;
  energy: EnergyRung;
  hygiene: HygieneRung;
  bladder_bowel: BladderRung;
  arousal: ArousalRung;
  health: HealthRung;
}

export interface WorldEvent {
  id: number;
  turn_id: number;
  branch_id: string;
  /** "onscreen" = witnessed by protagonist; "offscreen" = autonomous background NPC life */
  scope: "onscreen" | "offscreen";
  event_type: string;
  content: string;
  present_npcs: string[];
  location?: string;
  ingame_date: string;
}

export interface NPCMemory {
  id: number;
  npc_id: string;
  created_at_turn_id: number;
  branch_id: string;
  source_event_ids: number[];
  content: string;
  datetime: string;
  tags: string[];
  importance?: number;
  consolidated_into_core?: boolean;
}

export interface NPCDiaryEntry {
  id: number;
  npc_id: string;
  created_at_turn_id: number;
  branch_id: string;
  ingame_date: string;
  mood: string;
  title: string;
  /** Multi-paragraph intimate 1st-person diary entry covering both on-screen & off-screen life */
  content: string;
  /** Optional secret truth/ambition shift resulting from their day */
  updated_private_agenda?: string;
  tags: string[];
}

export interface NPCCard {
  id: string;
  name: string;
  age: number;
  gender: string;
  ethnicity: string;
  /** Mandatory real-world actor/actress name, suffixed with `(younger)` if minor */
  faceclaim: string;
  is_minor: boolean;
  physical: {
    height_build: string;
    hair: string;
    eyes: string;
    facial_features: string;
    distinguishing_marks: string;
  };
  visual_state: {
    /** Every item MUST include colour, make/brand, size, fit, fabric, pattern */
    garments: string[];
    /** Every item MUST include colour and type */
    accessories: string[];
    current_position: string;
  };
  psychology: {
    bio: string;
    personality: string;
    voice_and_tics: string;
    likes: string[];
    dislikes: string[];
    fears: string[];
    private_agenda: string;
  };
  location_state: {
    current_location: string;
    is_present: boolean;
    current_activity: string;
    schedule?: Record<string, string>;
  };
  /** Tier-1 compressed long-term memory summary (auto-rolled up every 10 episodic memories) */
  core_memory_summary?: string[];
  /** Pending event IDs (0 or 1; triggers synthesis at 2 — includes both onscreen & offscreen events!) */
  unconsolidated_event_ids: number[];
  /** Tier-2 episodic 1st-person memories (generated every 2 events) */
  memories: NPCMemory[];
  /** Long-form 1st-person Diary Entries written at end-of-day or after major personal milestones */
  diary_entries?: NPCDiaryEntry[];
}

export interface ProtagonistSheet {
  id: string;
  name: string;
  pov_anchor: string;
  age: number;
  gender: string;
  ethnicity: string;
  faceclaim: string;
  height_build: string;
  hair: string;
  eyes: string;
  distinguishing_marks: string;
  garments: string[];
  accessories: string[];
}

export interface TrackedVariables {
  ingame_datetime: string;
  day_of_week: string;
  time_mode: TimeMode;
  macro_location: string;
  micro_location: string;
  weather: string;
  vitals: VitalsLadders;
  custom: Record<string, unknown>;
}

export interface WorldCard {
  id: string;
  name: string;
  version: string;
  author?: string;
  description: string;
  world_rules: string;
  knowledge_gates?: {
    current_tier: number | string;
    tiers: Record<string, string[]>;
  };
  protagonist: ProtagonistSheet;
  tracked_variables: TrackedVariables;
  variable_definitions: Array<{
    key: string;
    type: "ladder" | "string" | "number" | "boolean" | "array" | "guid";
    rungs?: string[];
    rule: string;
  }>;
  seed_npcs: NPCCard[];
  first_message: string;
}

export interface ChatTurn {
  turn_id: number;
  branch_id: string;
  swipe_index: number;
  user_input: string;
  assistant_prose: string;
  npc_thoughts?: string[];
  offscreen_beats?: string[];
  image_url?: string;
  txt2img_prompt?: string;
}

export interface TurnSnapshot {
  turn_id: number;
  branch_id: string;
  timestamp: number;
  protagonist: ProtagonistSheet;
  tracked_variables: TrackedVariables;
  npcs: NPCCard[];
  macro_story_summary?: string;
  active_threads_ledger?: string[];
}

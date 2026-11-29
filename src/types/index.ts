export type TimeMode = "live" | "montage";

export type HungerRung = "Sated" | "Full" | "Peckish" | "Hungry" | "Ravenous" | "Starving";
export type EnergyRung = "Rested" | "OK" | "Tired" | "Weary" | "Collapsing";
export type HygieneRung = "Fresh" | "Clean" | "OK" | "Sweaty" | "Filthy";
export type BladderRung = "Fine" | "Need" | "Urgent" | "Emergency";
export type ArousalRung = "Unaroused" | "Curious" | "Receptive" | "Aching";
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
  turn_number?: number;
  event_type: string;
  content: string;
  present_npcs: string[];
  location?: string;
  ingame_date: string;
}

export interface NPCMemory {
  id: number;
  npc_id?: string;
  source_event_ids?: number[];
  content: string;
  datetime: string;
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
  };
  unconsolidated_event_ids: number[];
  memories: NPCMemory[];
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
  turn_number: number;
  user_input: string;
  assistant_prose: string;
  npc_thoughts?: string[];
  offscreen_beats?: string[];
  image_url?: string;
  txt2img_prompt?: string;
}

import type { NPCCard, NPCVoiceConfig } from "../types/index.ts";

export const DEFAULT_VOICE_PRESETS: Array<{
  id: string;
  label: string;
  provider: NPCVoiceConfig["provider"];
  gender: string;
  accent: string;
}> = [
  {
    id: "piper_en_US-lessac-high",
    label: "Piper TTS — Lessac High (Warm Narrator / Natural Cadence)",
    provider: "piper",
    gender: "female",
    accent: "Neutral",
  },
  {
    id: "piper_en_GB-alba-medium",
    label: "Piper TTS — Alba Medium (Crisp British Female)",
    provider: "piper",
    gender: "female",
    accent: "British",
  },
  {
    id: "piper_pt_PT-tugao-medium",
    label: "Piper TTS — Tugão Medium (Portuguese Male — Barreiro)",
    provider: "piper",
    gender: "male",
    accent: "Portuguese",
  },
  {
    id: "inworld_ashley",
    label: "Inworld AI — Ashley (Expressive Young Female)",
    provider: "inworld",
    gender: "female",
    accent: "Expressive",
  },
  {
    id: "inworld_marcus",
    label: "Inworld AI — Marcus (Deep Cinematic Narrator)",
    provider: "inworld",
    gender: "male",
    accent: "Cinematic",
  },
  {
    id: "inworld_elena",
    label: "Inworld AI — Elena (Guarded Eastern European)",
    provider: "inworld",
    gender: "female",
    accent: "Eastern European",
  },
  {
    id: "en-GB-SoniaNeural",
    label: "Sonia (British Female — Crisp Aristocratic)",
    provider: "edge",
    gender: "female",
    accent: "British",
  },
  {
    id: "en-GB-RyanNeural",
    label: "Ryan (British Male — Measured Baritone)",
    provider: "edge",
    gender: "male",
    accent: "British",
  },
  {
    id: "uk-UA-PolinaNeural",
    label: "Polina (Ukrainian-Inflected Female — Soft & Guarded)",
    provider: "edge",
    gender: "female",
    accent: "Ukrainian / Eastern European",
  },
  {
    id: "pt-PT-DuarteNeural",
    label: "Duarte (Portuguese Male — Warm & Pragmatic)",
    provider: "edge",
    gender: "male",
    accent: "Portuguese",
  },
  {
    id: "af_bella",
    label: "Kokoro Bella (Warm Expressive Female)",
    provider: "kokoro",
    gender: "female",
    accent: "Neutral",
  },
  {
    id: "am_adam",
    label: "Kokoro Adam (Deep Grounded Male)",
    provider: "kokoro",
    gender: "male",
    accent: "Neutral",
  },
  {
    id: "alloy",
    label: "OpenAI Alloy (Versatile Neutral)",
    provider: "openai",
    gender: "female",
    accent: "Neutral",
  },
  {
    id: "onyx",
    label: "OpenAI Onyx (Heavy Intimidating Male)",
    provider: "openai",
    gender: "male",
    accent: "Deep",
  },
];

/**
 * Returns the effective Voice Configuration for an NPC, falling back to an automatic
 * voice match based on the NPC's gender, age, and ethnicity if no override was manually set.
 */
export function resolveNpcVoiceConfig(npc: NPCCard): NPCVoiceConfig {
  if (npc.voice_config && npc.voice_config.voice_id) {
    return npc.voice_config;
  }

  const isFemale = npc.gender.toLowerCase().startsWith("f");
  const isUkrainian = npc.ethnicity.toLowerCase().includes("ukrain");
  const isBritish = npc.ethnicity.toLowerCase().includes("british");

  const defaultVoiceId = isFemale
    ? isUkrainian
      ? "uk-UA-PolinaNeural"
      : isBritish
        ? "en-GB-SoniaNeural"
        : "af_bella"
    : isBritish
      ? "en-GB-RyanNeural"
      : "onyx";

  return {
    enabled: true,
    provider: "browser",
    voice_id: defaultVoiceId,
    pitch: npc.is_minor ? 1.12 : 1.0,
    speed: 1.0,
    style_instructions: npc.psychology.voice_and_tics,
  };
}

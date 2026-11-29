import type { NPCCard, NPCVoiceConfig } from "../types/index.ts";

export const DEFAULT_VOICE_PRESETS: Array<{
  id: string;
  label: string;
  provider: NPCVoiceConfig["provider"];
  gender: string;
  accent: string;
  lang: string;
}> = [
  {
    id: "piper_en_US-lessac-high",
    label: "Piper TTS — Lessac High (US English Female Narrator)",
    provider: "piper",
    gender: "female",
    accent: "US English",
    lang: "en-US",
  },
  {
    id: "piper_en_US-ryan-high",
    label: "Piper TTS — Ryan High (US English Male Narrator)",
    provider: "piper",
    gender: "male",
    accent: "US English",
    lang: "en-US",
  },
  {
    id: "piper_en_GB-alba-medium",
    label: "Piper TTS — Alba Medium (British English Female)",
    provider: "piper",
    gender: "female",
    accent: "British English",
    lang: "en-GB",
  },
  {
    id: "piper_en_GB-northern_english_male-medium",
    label: "Piper TTS — Northern English Male (Grounded Baritone)",
    provider: "piper",
    gender: "male",
    accent: "British English",
    lang: "en-GB",
  },
  {
    id: "inworld_ashley",
    label: "Inworld AI — Ashley (Expressive English Female)",
    provider: "inworld",
    gender: "female",
    accent: "US English",
    lang: "en-US",
  },
  {
    id: "inworld_marcus",
    label: "Inworld AI — Marcus (Deep Cinematic English Narrator)",
    provider: "inworld",
    gender: "male",
    accent: "US English",
    lang: "en-US",
  },
  {
    id: "inworld_elena",
    label: "Inworld AI — Elena (English with Subtle Eastern European Cadence)",
    provider: "inworld",
    gender: "female",
    accent: "English",
    lang: "en-US",
  },
  {
    id: "en-GB-SoniaNeural",
    label: "Edge Neural — Sonia (British English Female)",
    provider: "edge",
    gender: "female",
    accent: "British English",
    lang: "en-GB",
  },
  {
    id: "en-US-GuyNeural",
    label: "Edge Neural — Guy (US English Male)",
    provider: "edge",
    gender: "male",
    accent: "US English",
    lang: "en-US",
  },
];

/**
 * Returns the effective Voice Configuration for an NPC, always defaulting to an English
 * voice so English roleplay text is never read by an OS-locale non-English synthesizer.
 */
export function resolveNpcVoiceConfig(npc: NPCCard): NPCVoiceConfig {
  if (npc.voice_config && npc.voice_config.voice_id) {
    return npc.voice_config;
  }

  const isFemale = npc.gender.toLowerCase().startsWith("f");
  const isBritish = npc.ethnicity.toLowerCase().includes("british");

  const defaultVoiceId = isFemale
    ? isBritish
      ? "piper_en_GB-alba-medium"
      : "inworld_ashley"
    : isBritish
      ? "piper_en_GB-northern_english_male-medium"
      : "inworld_marcus";

  return {
    enabled: true,
    provider: defaultVoiceId.startsWith("inworld_") ? "inworld" : "piper",
    voice_id: defaultVoiceId,
    pitch: npc.is_minor ? 1.1 : 1.0,
    speed: 1.0,
    style_instructions: npc.psychology.voice_and_tics,
  };
}

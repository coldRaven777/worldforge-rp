import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import type {
  ChatTurn,
  NPCCard,
  NPCDiaryEntry,
  NPCMemory,
  NPCVoiceConfig,
  SillyTavernLorebook,
  SillyTavernLorebookEntry,
  WorldCard,
  WorldEvent,
} from "./src/types/index.ts";
import {
  buildPromptStack,
  formatCharacterVisualLine,
  type PromptStackConfig,
} from "./src/engine/prompt-builder.ts";
import {
  generateEndOfDayNpcDiaries,
  processEventsAndConsolidateMemories,
} from "./src/engine/memory-engine.ts";
import { TurnSnapshotStore } from "./src/engine/snapshot-store.ts";
import {
  enforceFaceclaimLock,
  enforceGarmentListSpecificity,
  sanitizeVitalsLadders,
} from "./src/engine/validators.ts";
import {
  evaluateLorebooksForTurn,
  exportSillyTavernLorebook,
  importSillyTavernLorebook,
} from "./src/engine/lorebook-engine.ts";
import { DEFAULT_VOICE_PRESETS, resolveNpcVoiceConfig } from "./src/providers/tts.ts";
import {
  callLLM,
  parseJsonFromLlmOutput,
  setGlobalLlmLogger,
  type LLMProviderConfig,
} from "./src/providers/llm.ts";
import {
  CURATED_GRAYDIENT_WORKFLOWS,
  fetchGraydientWorkflows,
  generateSceneImage,
  setGlobalImageLogger,
  type GraydientWorkflowInfo,
  type ImageProviderConfig,
} from "./src/providers/image.ts";
import { cooldownRemainingMs, isTrustedLocalOrigin, resolveConnectionTestKey } from "./src/providers/connection-test.ts";
import { computeMemoryEmbedding, rankNpcMemoriesHybrid } from "./src/engine/vector-memory.ts";
import { advanceIngameDatetime, calculateRealisticActionCost, stepLadder } from "./src/engine/time.ts";
import { extractNewNpcName, inferNpcGender } from "./src/engine/npc-input.ts";
import { buildNpcCardFromRawLlmObject } from "./src/engine/npc-factory.ts";

let cachedGraydientWorkflows: GraydientWorkflowInfo[] = [...CURATED_GRAYDIENT_WORKFLOWS];
const LLM_PROVIDER_TEST_COOLDOWN_MS = 15_000;
const lastLlmProviderTestAt = new Map<string, number>();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// Universal System, Agent, LLM, Image & UI Telemetry Logger
// ============================================================================
export interface SystemLogEntry {
  id: number;
  timestamp: string;
  level: "info" | "warn" | "error";
  category: string;
  message: string;
  details?: Record<string, unknown>;
}

const LOGS_DIR = path.join(__dirname, "logs");
const LOG_FILE_PATH = path.join(LOGS_DIR, "worldforge.log");
const MAX_LOG_BUFFER = 600;
let nextLogId = 1;
const systemLogsBuffer: SystemLogEntry[] = [];

export function wfLog(
  category: string,
  level: "info" | "warn" | "error",
  message: string,
  details?: Record<string, unknown>
): SystemLogEntry {
  const entry: SystemLogEntry = {
    id: nextLogId++,
    timestamp: new Date().toISOString(),
    level,
    category,
    message,
    details,
  };
  systemLogsBuffer.push(entry);
  if (systemLogsBuffer.length > MAX_LOG_BUFFER) {
    systemLogsBuffer.splice(0, systemLogsBuffer.length - MAX_LOG_BUFFER);
  }
  const timeShort = entry.timestamp.slice(11, 23);
  const prefix = `[${timeShort}] [${level.toUpperCase()}] [${category}]`;
  if (level === "error") {
    console.error(`${prefix} ${message}`, details ? JSON.stringify(details).slice(0, 400) : "");
  } else if (level === "warn") {
    console.warn(`${prefix} ${message}`, details ? JSON.stringify(details).slice(0, 300) : "");
  } else {
    console.log(`${prefix} ${message}`);
  }
  if (process.env.WF_CLEAN_BOOT_TEST !== "1") {
    try {
      if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });
      const line = `${entry.timestamp} [${level.toUpperCase()}] [${category}] ${message}${
        details ? ` | ${JSON.stringify(details)}` : ""
      }\n`;
      fs.appendFileSync(LOG_FILE_PATH, line, "utf8");
    } catch {
      // ignore disk log errors
    }
  }
  return entry;
}

setGlobalLlmLogger(({ level, category, message, details }) => {
  wfLog(category, level, message, details);
});

setGlobalImageLogger(({ level, category, message, details }) => {
  wfLog(category, level, message, details);
});

// Load initial prompts & world cards from disk
const readText = (rel: string) => fs.readFileSync(path.join(__dirname, rel), "utf-8");
const readJson = <T>(rel: string): T => JSON.parse(readText(rel)) as T;

const defaultSystemPrompt = readText("prompts/01-system-prompt.md");
const defaultPostHistoryPrompt = readText("prompts/09-post-history-prompt.md");
const defaultPreTurnDirectorPrompt = readText("prompts/agents/pre-turn-director.md");
const defaultVisualAgentPrompt = readText("prompts/agents/visual-agent.md");
const defaultVariableEventPrompt = readText("prompts/agents/variable-event-agent.md");
const defaultMemorySynthPrompt = readText("prompts/agents/memory-synthesizer.md");
const defaultOffscreenDiaryPrompt = readText("prompts/agents/offscreen-diary-agent.md");

const DEFAULT_VARIABLE_DEFINITIONS: WorldCard["variable_definitions"] = [
  {
    key: "vitals.hunger",
    type: "ladder",
    rungs: ["Sated", "Full", "Peckish", "Hungry", "Ravenous", "Starving"],
    rule: "Advances by elapsed time x physical exertion; resets on meals.",
  },
  {
    key: "vitals.energy",
    type: "ladder",
    rungs: ["Rested", "OK", "Tired", "Weary", "Collapsing"],
    rule: "Decays over waking hours; resets on sleep.",
  },
  {
    key: "vitals.hygiene",
    type: "ladder",
    rungs: ["Fresh", "Clean", "OK", "Sweaty", "Filthy"],
    rule: "Decays with physical activity, heat, and time; socially noticed by NPCs.",
  },
  {
    key: "vitals.bladder_bowel",
    type: "ladder",
    rungs: ["Fine", "Need", "Urgent", "Emergency"],
    rule: "Advances over hours and after meals/drinks.",
  },
  {
    key: "vitals.arousal",
    type: "ladder",
    rungs: ["Unaroused", "Curious", "Receptive", "Aching"],
    rule: "Shifts contextually.",
  },
  {
    key: "vitals.health",
    type: "ladder",
    rungs: ["Healthy", "Sore", "Injured/Ill", "Critical"],
    rule: "Named conditions persist until realistically treated.",
  },
];

// Standalone Global Lorebook Library (Create, Select, Import, Edit, Export)
const lorebookLibrary = new Map<string, SillyTavernLorebook & { id: string }>();
let activeLorebookId: string = "";

// Standalone Reusable World Cards Library (Templates separate from Chat Sessions!)
const worldCardsLibrary = new Map<string, WorldCard>();

export interface WorldSessionState {
  sessionId: string;
  worldCardId: string;
  chatTitle: string;
  world: WorldCard;
  npcs: NPCCard[];
  events: WorldEvent[];
  chatHistory: ChatTurn[];
  macroStorySummary: string;
  activeThreadsLedger: string[];
  authorsNote: string;
  authorsNoteDepth: number;
  branchId: string;
  hasStarted: boolean;
  lastPlayedAt: string;
  snapshotStore: TurnSnapshotStore;
}

const sessions = new Map<string, WorldSessionState>();

function createBlankWorldTemplate(): WorldCard {
  return {
    id: "world_template_blank",
    name: "Untitled World Card",
    version: "1.0.0",
    author: "User",
    description: "",
    world_rules: "",
    protagonist: {
      id: "char_protagonist",
      name: "",
      pov_anchor: "",
      description: "",
      personality: "",
      age: 20,
      gender: "",
      ethnicity: "",
      faceclaim: "",
      height_build: "",
      hair: "",
      eyes: "",
      distinguishing_marks: "",
      garments: [],
      accessories: [],
      unconsolidated_event_ids: [],
      memories: [],
      diary_entries: [],
    },
    tracked_variables: {
      ingame_datetime: "01-01-2025, 12:00",
      day_of_week: "Monday",
      time_mode: "live",
      macro_location: "",
      micro_location: "",
      weather: "",
      vitals: {
        hunger: "Full",
        energy: "Rested",
        hygiene: "Fresh",
        bladder_bowel: "Fine",
        arousal: "Unaroused",
        health: "Healthy",
      },
      custom: {},
    },
    variable_definitions: [
      ...structuredClone(DEFAULT_VARIABLE_DEFINITIONS),
      {
        key: "custom.protagonist_age",
        type: "number",
        rule: "Dynamic age of the protagonist; extracted from World Description / First Message and incremented automatically as years/birthdays pass.",
      },
    ],
    seed_npcs: [],
    lorebooks: [],
    first_message: "",
  };
}

const BANNED_FAKE_SEED_NPC_NAMES = new Set([
  "director marcus vance",
  "elena rostova",
  "inspector arthur pendelton",
  "victor thorne",
]);

/**
 * Enforces anti-omnipresence on existing NPCs and strips any legacy fake placeholder NPCs.
 * NEVER pre-seeds hardcoded NPCs or locations — all NPCs and off-screen locations are generated 100% by the LLM from the roleplay!
 */
function ensureOffscreenWorldLocationsAndActors(world: WorldCard, npcs: NPCCard[]): void {
  // Purge any legacy fake placeholder NPCs if present from older store files
  for (let i = npcs.length - 1; i >= 0; i--) {
    if (BANNED_FAKE_SEED_NPC_NAMES.has((npcs[i].name || "").toLowerCase().trim())) {
      npcs.splice(i, 1);
    }
  }

  const onScreenLoc = (world.tracked_variables.micro_location || "").toLowerCase().trim();
  for (const n of npcs) {
    if (
      !n.location_state.is_present &&
      onScreenLoc &&
      n.location_state.current_location.toLowerCase().trim() === onScreenLoc
    ) {
      n.location_state.current_location = `${world.tracked_variables.macro_location || world.name} — Autonomous Sector`;
    }
  }
}

function initSession(
  card: WorldCard,
  hasStarted = false,
  customSessionId?: string,
  customChatTitle?: string
): WorldSessionState {
  const clonedCard = structuredClone(card);
  if (!clonedCard.protagonist.memories) clonedCard.protagonist.memories = [];
  if (!clonedCard.protagonist.diary_entries) clonedCard.protagonist.diary_entries = [];
  if (!clonedCard.protagonist.unconsolidated_event_ids) {
    clonedCard.protagonist.unconsolidated_event_ids = [];
  }
  const npcs: NPCCard[] = structuredClone(clonedCard.seed_npcs ?? []).map((npc) => ({
    ...npc,
    voice_config: resolveNpcVoiceConfig(npc),
    diary_entries: npc.diary_entries ?? [],
    core_memory_summary: npc.core_memory_summary ?? [],
    agenda_progress_steps: npc.psychology.agenda_progress_steps ?? [],
  }));

  ensureOffscreenWorldLocationsAndActors(clonedCard, npcs);

  const snapshotStore = new TurnSnapshotStore();
  const sessId = customSessionId || clonedCard.id;
  const state: WorldSessionState = {
    sessionId: sessId,
    worldCardId: card.id,
    chatTitle: customChatTitle || `${clonedCard.name} — Main Run`,
    world: clonedCard,
    npcs,
    events: [],
    chatHistory: [],
    macroStorySummary: `Simulation initialized in ${clonedCard.name}.`,
    activeThreadsLedger: npcs.map((n) => `${n.name}: ${n.psychology.private_agenda}`),
    authorsNote: "",
    authorsNoteDepth: 0,
    branchId: "main",
    hasStarted,
    lastPlayedAt: new Date().toISOString(),
    snapshotStore,
  };

  snapshotStore.saveSnapshot({
    turnId: 0,
    branchId: "main",
    world: state.world,
    npcs: state.npcs,
    macroStorySummary: state.macroStorySummary,
    activeThreadsLedger: state.activeThreadsLedger,
  });

  return state;
}

// ============================================================================
// Auto-Discover Local API Key & Persistent User Store (data/user-store.json)
// ============================================================================
function discoverOpenRouterKey(): string {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  const candidateEnvPaths = [
    path.join(__dirname, ".env"),
    "C:/Users/filip/AppData/Local/hermes/.env",
  ];
  for (const p of candidateEnvPaths) {
    try {
      if (fs.existsSync(p)) {
        const txt = fs.readFileSync(p, "utf8");
        const m = txt.match(/^OPENROUTER_API_KEY=(.+)$/m);
        if (m && m[1].trim()) return m[1].trim();
      }
    } catch {
      // ignore
    }
  }
  return "";
}

function discoverGraydientKey(): string {
  if (process.env.GRAYDIENT_API_KEY) return process.env.GRAYDIENT_API_KEY;
  const candidateSecretPaths = [
    "C:/SillyTavern/data/default-user/secrets.json",
    "C:/SillyTavern-Launcher/SillyTavern/data/default-user/secrets.json",
  ];
  for (const sp of candidateSecretPaths) {
    try {
      if (fs.existsSync(sp)) {
        const parsed = JSON.parse(fs.readFileSync(sp, "utf8"));
        const k = parsed.api_key_graydient || parsed.graydient_api_key || parsed.GRAYDIENT_API_KEY;
        if (typeof k === "string" && k.trim()) return k.trim();
      }
    } catch {
      // ignore
    }
  }
  return "";
}

function discoverNanoGptKey(): string {
  if (process.env.NANOGPT_API_KEY) return process.env.NANOGPT_API_KEY;
  const candidateSecretPaths = [
    "C:/SillyTavern/data/default-user/secrets.json",
    "C:/SillyTavern-Launcher/SillyTavern/data/default-user/secrets.json",
  ];
  for (const sp of candidateSecretPaths) {
    try {
      if (fs.existsSync(sp)) {
        const parsed = JSON.parse(fs.readFileSync(sp, "utf8"));
        const k = parsed.api_key_nanogpt || parsed.nanogpt_api_key || parsed.NANOGPT_API_KEY;
        if (typeof k === "string" && k.trim()) return k.trim();
      }
    } catch {
      // ignore
    }
  }
  return "";
}

const discoveredApiKey = discoverOpenRouterKey();
const discoveredNanoGptKey = discoverNanoGptKey();
const discoveredGraydientKey = discoverGraydientKey();
const USER_STORE_PATH = path.join(__dirname, "data", "user-store.json");

let activeWorldId = "";
let fallbackSession = initSession(createBlankWorldTemplate(), false);

let editablePrompts = {
  systemPrompt: defaultSystemPrompt,
  postHistoryPrompt: defaultPostHistoryPrompt,
  preTurnDirector: defaultPreTurnDirectorPrompt,
  visualAgent: defaultVisualAgentPrompt,
  variableEventAgent: defaultVariableEventPrompt,
  memorySynthesizer: defaultMemorySynthPrompt,
  offscreenDiaryAgent: defaultOffscreenDiaryPrompt,
};

let providerSettings: {
  useLiveLLM: boolean;
  openRouterApiKey: string;
  nanoGptApiKey: string;
  chatAgent: LLMProviderConfig;
  utilityAgent: LLMProviderConfig;
  imageProviderType: "svg_preview" | "fal" | "comfyui" | "graydient";
  falApiKey: string;
  falEndpoint: string;
  comfyBaseUrl: string;
  graydientApiKey: string;
  graydientWorkflow: string;
} = {
  useLiveLLM: Boolean(discoveredNanoGptKey || discoveredApiKey) && process.env.WF_OFFLINE_TEST !== "1",
  openRouterApiKey: discoveredApiKey,
  nanoGptApiKey: discoveredNanoGptKey,
  chatAgent: {
    provider: discoveredNanoGptKey ? "nanogpt" : "openrouter",
    apiKey: discoveredNanoGptKey || discoveredApiKey,
    model: discoveredNanoGptKey ? "z-ai/glm-5.3-flash-uncensored" : "google/gemini-2.5-flash",
    temperature: 0.75,
    maxTokens: 8192,
    enablePromptCaching: true,
  },
  utilityAgent: {
    provider: discoveredNanoGptKey ? "nanogpt" : "openrouter",
    apiKey: discoveredNanoGptKey || discoveredApiKey,
    model: discoveredNanoGptKey ? "z-ai/glm-5.3-flash-uncensored" : "google/gemini-2.5-flash",
    temperature: 0.3,
    maxTokens: 8192,
    enablePromptCaching: true,
  },
  imageProviderType: discoveredGraydientKey ? "graydient" : "svg_preview",
  falApiKey: process.env.FAL_KEY ?? "",
  falEndpoint: "fal-ai/flux/dev",
  comfyBaseUrl: "http://127.0.0.1:8188",
  graydientApiKey: discoveredGraydientKey,
  graydientWorkflow: "flux-dev",
};

function syncActiveLlmCredentials(): void {
  const activeProv = providerSettings.chatAgent.provider;
  if (activeProv === "nanogpt") {
    const key = providerSettings.nanoGptApiKey || providerSettings.chatAgent.apiKey;
    providerSettings.chatAgent.apiKey = key;
    providerSettings.utilityAgent.provider = "nanogpt";
    providerSettings.utilityAgent.apiKey = key;
    providerSettings.utilityAgent.model = providerSettings.chatAgent.model;
  } else {
    const key = providerSettings.openRouterApiKey || providerSettings.chatAgent.apiKey;
    providerSettings.chatAgent.apiKey = key;
    providerSettings.utilityAgent.provider = "openrouter";
    providerSettings.utilityAgent.apiKey = key;
    providerSettings.utilityAgent.model = providerSettings.chatAgent.model || "google/gemini-2.5-flash";
  }
}

/**
 * Calls the user's configured LLM provider and model directly without ever switching providers or models behind the user's back.
 */
async function callLlmResilient(params: {
  config: LLMProviderConfig;
  messages: Parameters<typeof callLLM>[0]["messages"];
  jsonMode?: boolean;
  label?: string;
}): Promise<string> {
  syncActiveLlmCredentials();
  return await callLLM({
    ...params,
    config: {
      ...params.config,
      provider: providerSettings.chatAgent.provider,
      model: providerSettings.chatAgent.model,
      apiKey: providerSettings.chatAgent.apiKey,
      maxTokens: Math.max(params.config.maxTokens ?? 8192, 8192),
    },
  });
}

const LEGACY_DEFAULT_AUTHORS_NOTE =
  "Maintain strict POV & Agency lock on the protagonist. Render rich sensory detail across sight, sound, touch, temperature, and smell.";

function loadUserStoreFromDisk(): void {
  if (process.env.WF_CLEAN_BOOT_TEST === "1") return;
  try {
    if (!fs.existsSync(USER_STORE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(USER_STORE_PATH, "utf8"));
    if (raw.providerSettings && typeof raw.providerSettings === "object") {
      const ps = raw.providerSettings;
      if (typeof ps.imageProviderType === "string") {
        providerSettings.imageProviderType = ps.imageProviderType;
      }
      if (typeof ps.graydientApiKey === "string" && ps.graydientApiKey.trim()) {
        providerSettings.graydientApiKey = ps.graydientApiKey.trim();
      }
      if (typeof ps.graydientWorkflow === "string" && ps.graydientWorkflow.trim()) {
        providerSettings.graydientWorkflow = ps.graydientWorkflow.trim();
      }
      if (typeof ps.falApiKey === "string" && ps.falApiKey.trim()) {
        providerSettings.falApiKey = ps.falApiKey.trim();
      }
      if (typeof ps.falEndpoint === "string" && ps.falEndpoint.trim()) {
        providerSettings.falEndpoint = ps.falEndpoint.trim();
      }
      if (typeof ps.comfyBaseUrl === "string" && ps.comfyBaseUrl.trim()) {
        providerSettings.comfyBaseUrl = ps.comfyBaseUrl.trim();
      }
      if (typeof ps.useLiveLLM === "boolean" && process.env.WF_OFFLINE_TEST !== "1") {
        providerSettings.useLiveLLM = ps.useLiveLLM;
      }
      if (typeof ps.openRouterApiKey === "string" && ps.openRouterApiKey.trim()) {
        providerSettings.openRouterApiKey = ps.openRouterApiKey.trim();
      }
      if (typeof ps.nanoGptApiKey === "string" && ps.nanoGptApiKey.trim()) {
        providerSettings.nanoGptApiKey = ps.nanoGptApiKey.trim();
      }
      if (ps.chatAgent && typeof ps.chatAgent === "object") {
        if (typeof ps.chatAgent.provider === "string") {
          providerSettings.chatAgent.provider = ps.chatAgent.provider;
        }
        if (typeof ps.chatAgent.model === "string" && ps.chatAgent.model.trim()) {
          providerSettings.chatAgent.model = ps.chatAgent.model.trim();
        }
        if (
          typeof ps.chatAgent.apiKey === "string" &&
          ps.chatAgent.apiKey.trim() &&
          ps.chatAgent.apiKey !== "•••SET•••"
        ) {
          if (providerSettings.chatAgent.provider === "nanogpt") {
            providerSettings.nanoGptApiKey = ps.chatAgent.apiKey.trim();
          } else {
            providerSettings.openRouterApiKey = ps.chatAgent.apiKey.trim();
          }
          providerSettings.chatAgent.apiKey = ps.chatAgent.apiKey.trim();
        }
      }
      syncActiveLlmCredentials();
    }
    if (Array.isArray(raw.lorebooks)) {
      for (const lb of raw.lorebooks) {
        if (lb && lb.id) lorebookLibrary.set(lb.id, lb);
      }
    }
    if (typeof raw.activeLorebookId === "string") {
      activeLorebookId = raw.activeLorebookId;
    }
    if (Array.isArray(raw.worldCards)) {
      for (const wc of raw.worldCards) {
        if (wc && wc.id) {
          const clonedWc = structuredClone(wc);
          if (Array.isArray(clonedWc.seed_npcs)) {
            ensureOffscreenWorldLocationsAndActors(clonedWc, clonedWc.seed_npcs);
          }
          worldCardsLibrary.set(clonedWc.id, clonedWc);
        }
      }
    }
    if (Array.isArray(raw.worlds)) {
      for (const wItem of raw.worlds) {
        if (!wItem || !wItem.world || !wItem.world.id) continue;
        const cardId = String(wItem.worldCardId || wItem.world.id.replace(/^chat_\d+_/, ""));
        if (!worldCardsLibrary.has(cardId)) {
          const cleanBlueprint = structuredClone(wItem.world);
          cleanBlueprint.id = cardId;
          cleanBlueprint.name = cleanBlueprint.name.replace(/\s*\[(?:New Run|Run|Branch).*?\]$/i, "");
          if (!cleanBlueprint.protagonist.description) {
            cleanBlueprint.protagonist.description =
              cleanBlueprint.name.toLowerCase().includes("potter")
                ? "11-year-old orphan raised by her abusive Muggle aunt and uncle (Petunia and Vernon Dursley), unaware until midnight on her eleventh birthday that she is the famous Girl Who Lived in the wizarding world."
                : `${cleanBlueprint.protagonist.name} navigating ${cleanBlueprint.name}.`;
          }
          if (!cleanBlueprint.protagonist.personality) {
            cleanBlueprint.protagonist.personality =
              cleanBlueprint.name.toLowerCase().includes("potter")
                ? "Observant, cautious from years of neglect, quietly resilient, curious, and quick on her feet when cornered."
                : "Observant, adaptable, and self-determined.";
          }
          worldCardsLibrary.set(cardId, cleanBlueprint);
        }
        const sessId = String(wItem.sessionId || wItem.world.id);
        const sess = initSession(
          wItem.world,
          Boolean(wItem.hasStarted || (Array.isArray(wItem.chatHistory) && wItem.chatHistory.length > 0)),
          sessId,
          wItem.chatTitle || `${wItem.world.name} — Chat #1`
        );
        sess.worldCardId = cardId;
        if (!sess.world.protagonist.description) {
          sess.world.protagonist.description = worldCardsLibrary.get(cardId)?.protagonist.description || "";
        }
        if (!sess.world.protagonist.personality) {
          sess.world.protagonist.personality = worldCardsLibrary.get(cardId)?.protagonist.personality || "";
        }
        sess.npcs = Array.isArray(wItem.npcs)
          ? wItem.npcs.map((npc: NPCCard) => ({
              ...npc,
              voice_config: resolveNpcVoiceConfig(npc),
              diary_entries: npc.diary_entries ?? [],
              core_memory_summary: npc.core_memory_summary ?? [],
              agenda_progress_steps: npc.psychology?.agenda_progress_steps ?? [],
            }))
          : sess.npcs;
        ensureOffscreenWorldLocationsAndActors(sess.world, sess.npcs);
        const bannedFakeLocRegex = /Central Command Office|Old Quarter Safe House|Precinct Archives|Waterfront Warehouse 4/i;
        sess.events = Array.isArray(wItem.events)
          ? wItem.events.filter((e: WorldEvent) => !bannedFakeLocRegex.test(e.location || "") && !bannedFakeLocRegex.test(e.content || ""))
          : [];
        sess.chatHistory = Array.isArray(wItem.chatHistory)
          ? wItem.chatHistory.map((t: ChatTurn) => ({
              ...t,
              offscreen_beats: Array.isArray(t.offscreen_beats)
                ? t.offscreen_beats.filter((b: string) => !bannedFakeLocRegex.test(b))
                : [],
            }))
          : [];
        sess.macroStorySummary = wItem.macroStorySummary || sess.macroStorySummary;
        sess.activeThreadsLedger = Array.isArray(wItem.activeThreadsLedger)
          ? wItem.activeThreadsLedger
          : sess.activeThreadsLedger;
        const loadedAn = typeof wItem.authorsNote === "string" ? wItem.authorsNote : "";
        sess.authorsNote = loadedAn === LEGACY_DEFAULT_AUTHORS_NOTE ? "" : loadedAn;
        sess.authorsNoteDepth =
          typeof wItem.authorsNoteDepth === "number" ? wItem.authorsNoteDepth : 0;
        sess.lastPlayedAt = wItem.lastPlayedAt || sess.lastPlayedAt;
        sessions.set(sessId, sess);
      }
    }
    if (typeof raw.activeWorldId === "string" && sessions.has(raw.activeWorldId)) {
      activeWorldId = raw.activeWorldId;
    } else if (sessions.size > 0) {
      activeWorldId = Array.from(sessions.keys())[0];
    }
  } catch (err) {
    console.error("Failed to load data/user-store.json:", err);
  }
}

function saveUserStoreToDisk(): void {
  if (process.env.WF_CLEAN_BOOT_TEST === "1") return;
  try {
    const dir = path.dirname(USER_STORE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const payload = {
      activeWorldId,
      activeLorebookId,
      providerSettings: {
        useLiveLLM: providerSettings.useLiveLLM,
        openRouterApiKey: providerSettings.openRouterApiKey,
        nanoGptApiKey: providerSettings.nanoGptApiKey,
        imageProviderType: providerSettings.imageProviderType,
        graydientApiKey: providerSettings.graydientApiKey,
        graydientWorkflow: providerSettings.graydientWorkflow,
        falApiKey: providerSettings.falApiKey,
        falEndpoint: providerSettings.falEndpoint,
        comfyBaseUrl: providerSettings.comfyBaseUrl,
        chatAgent: {
          provider: providerSettings.chatAgent.provider,
          model: providerSettings.chatAgent.model,
          apiKey: providerSettings.chatAgent.apiKey,
        },
      },
      lorebooks: Array.from(lorebookLibrary.values()),
      worldCards: Array.from(worldCardsLibrary.values()),
      worlds: Array.from(sessions.values()).map((s) => ({
        sessionId: s.sessionId,
        worldCardId: s.worldCardId,
        chatTitle: s.chatTitle,
        hasStarted: s.hasStarted,
        lastPlayedAt: s.lastPlayedAt,
        macroStorySummary: s.macroStorySummary,
        activeThreadsLedger: s.activeThreadsLedger,
        authorsNote: s.authorsNote,
        authorsNoteDepth: s.authorsNoteDepth ?? 0,
        branchId: s.branchId,
        chatHistory: s.chatHistory,
        events: s.events,
        npcs: s.npcs,
        world: s.world,
      })),
    };
    fs.writeFileSync(USER_STORE_PATH, JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    console.error("Failed to save data/user-store.json:", err);
  }
}

loadUserStoreFromDisk();


function generateSvgSceneDataUrl(params: {
  worldName: string;
  location: string;
  datetime: string;
  weather: string;
  characters: Array<{ name: string; faceclaim: string; isProtagonist?: boolean }>;
}): string {
  const isHogwarts = params.worldName.toLowerCase().includes("hogwarts");
  const skyGrad = isHogwarts
    ? `<stop offset="0%" stop-color="#050811"/><stop offset="45%" stop-color="#0d1b2a"/><stop offset="100%" stop-color="#14281d"/>`
    : `<stop offset="0%" stop-color="#050709"/><stop offset="50%" stop-color="#0b1924"/><stop offset="100%" stop-color="#111d18"/>`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMid slice">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">${skyGrad}</linearGradient>
      <radialGradient id="glow" cx="0.72" cy="0.22" r="0.55">
        <stop offset="0%" stop-color="rgba(16, 185, 129, 0.22)"/>
        <stop offset="55%" stop-color="rgba(59, 130, 246, 0.06)"/>
        <stop offset="100%" stop-color="rgba(0, 0, 0, 0)"/>
      </radialGradient>
      <linearGradient id="vignette" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="rgba(0,0,0,0.55)"/>
        <stop offset="25%" stop-color="rgba(0,0,0,0.05)"/>
        <stop offset="68%" stop-color="rgba(0,0,0,0.25)"/>
        <stop offset="100%" stop-color="rgba(5,7,9,0.95)"/>
      </linearGradient>
    </defs>
    <rect width="1920" height="1080" fill="url(#sky)"/>
    <rect width="1920" height="1080" fill="url(#glow)"/>
    <path d="M0,740 L420,620 L960,665 L1480,610 L1920,730 L1920,1080 L0,1080 Z" fill="rgba(7, 11, 14, 0.75)" stroke="rgba(255,255,255,0.05)"/>
    <line x1="0" y1="790" x2="1920" y2="790" stroke="rgba(16, 185, 129, 0.18)" stroke-width="1"/>
    <polygon points="1380,0 1580,0 1120,1080 780,1080" fill="rgba(255,255,255,0.025)"/>
    <polygon points="980,0 1110,0 640,1080 420,1080" fill="rgba(16,185,129,0.025)"/>
    <rect width="1920" height="1080" fill="url(#vignette)"/>
  </svg>`;

  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

let lastImageProviderError = "";

function stripGarmentMetadataNoise(item: string): string {
  return item
    .replace(/\([^)]*(?:size|fit|unbranded|solid|marks\s*&\s*spencer|laura\s*ashley)[^)]*\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Gives the LLM 100% power to generate Present Scene NPCs, Off-Screen World Locations, Off-Screen NPCs,
 * and Initial Off-Screen Beats directly from the user's World Card, Attached Lorebooks, and Roleplay Prose (zero pre-seeding!).
 */
async function bootstrapWorldCastAndLocationsWithLLM(session: WorldSessionState): Promise<void> {
  const { world, npcs, events } = session;
  ensureOffscreenWorldLocationsAndActors(world, npcs);

  if (!providerSettings.useLiveLLM || !providerSettings.utilityAgent.apiKey) {
    return;
  }

  const sceneText = (session.chatHistory.at(-1)?.assistant_prose || world.first_message || "").trim();
  const hasPresentNpcs = npcs.some((n) => n.location_state.is_present);
  const offscreenLocationsCount = new Set(
    npcs.filter((n) => !n.location_state.is_present).map((n) => n.location_state.current_location)
  ).size;

  if (hasPresentNpcs && offscreenLocationsCount >= 3 && events.some((e) => e.scope === "offscreen")) {
    return;
  }

  const lorebookContext = (world.lorebooks || [])
    .flatMap((lb) => Object.values(lb.entries || {}))
    .slice(0, 12)
    .map((e) => `[${e.comment || (e.key || []).join(", ")}]: ${(e.content || "").slice(0, 350)}`)
    .join("\n");

  try {
    wfLog(
      "LLM-BOOTSTRAP",
      "info",
      `Generating Present NPCs & Off-Screen Locations from roleplay for "${world.name}" via ${providerSettings.chatAgent.provider.toUpperCase()} (${providerSettings.chatAgent.model})...`
    );
    const raw = await callLlmResilient({
      config: providerSettings.utilityAgent,
      jsonMode: true,
      label: "Roleplay Cast & Off-Screen World Generator",
      messages: [
        {
          role: "system",
          content: `You are the Master Roleplay World & Cast Generator Agent.
Read the user's World Name, World Description, World Rules, Attached Lorebook Entries, Protagonist, and Opening/Current Scene Prose.
Your job is to generate from scratch — strictly faithful to THIS specific universe, setting, time period, and scene text:
1. "inferred_variables":
   - "protagonist_age": number (inferred age of protagonist "${world.protagonist.name}" from the description/scene),
   - "protagonist_garments": string[] (concrete clothes worn by the protagonist in this exact opening scene with colour and fabric),
   - "protagonist_accessories": string[] (items worn/held by the protagonist in this scene),
   - "macro_location": string (city/region/country of the scene),
   - "micro_location": string (exact room/spot of the scene),
   - "weather": string (weather & lighting in the scene),
   - "ingame_datetime": string ("DD-MM-YYYY, HH:MM" inferred from the setting/scene if mentioned).
2. "present_npcs":
   - Identify EVERY character (other than the protagonist "${world.protagonist.name}") who is physically PRESENT inside "${world.tracked_variables.micro_location || "the current scene"}" in "scene_prose" right now (including family members, companions, antagonists, or arrivals mentioned in the scene).
   - If the protagonist is genuinely 100% alone in "scene_prose", return [].
   - For each present character, provide concrete physical attributes (height/build, hair length/color/style, eye color, facial anatomy, skin tone, real actor/actress faceclaim, concrete garments with colors/fabrics worn in this scene, accessories, and their exact 3D pose/position in the room right now).
3. "offscreen_sectors":
   - Generate 4 distinct, lore-authentic OFF-SCREEN LOCATIONS that exist elsewhere in THIS specific world/universe right now (outside the protagonist's room).
   - At each off-screen location, station 1 important canon or setting-authentic OFF-SCREEN NPC who belongs to this world and has an active stake or agenda in the overarching story.
   - Write an opening 3-sentence "initial_beat" (60-90 words) happening right now at that off-screen location, including concrete physical action and at least one line of spoken dialogue in quotes "...", plus a 1-sentence "ripple_effect" on the world.

Return ONLY valid JSON matching this schema:
{
  "inferred_variables": {
    "protagonist_age": number,
    "protagonist_garments": string[],
    "protagonist_accessories": string[],
    "macro_location": string,
    "micro_location": string,
    "weather": string,
    "ingame_datetime": string
  },
  "present_npcs": [
    {
      "name": string,
      "age": number,
      "gender": "male" | "female",
      "ethnicity": string,
      "faceclaim": string,
      "height_build": string,
      "hair": string,
      "eyes": string,
      "facial_features": string,
      "distinguishing_marks": string,
      "garments": string[],
      "accessories": string[],
      "current_position": string,
      "bio": string,
      "personality": string,
      "voice_and_tics": string,
      "private_agenda": string
    }
  ],
  "offscreen_sectors": [
    {
      "location": string,
      "npc": {
        "name": string,
        "age": number,
        "gender": "male" | "female",
        "ethnicity": string,
        "faceclaim": string,
        "height_build": string,
        "hair": string,
        "eyes": string,
        "facial_features": string,
        "distinguishing_marks": string,
        "garments": string[],
        "accessories": string[],
        "bio": string,
        "personality": string,
        "voice_and_tics": string,
        "private_agenda": string
      },
      "initial_beat": string,
      "ripple_effect": string
    }
  ]
}`,
        },
        {
          role: "user",
          content: JSON.stringify({
            world_name: world.name,
            world_description: world.description,
            world_rules: world.world_rules,
            lorebook_context: lorebookContext || null,
            protagonist: {
              name: world.protagonist.name,
              description: world.protagonist.description,
              personality: world.protagonist.personality,
              current_age: world.protagonist.age,
            },
            current_tracked_variables: world.tracked_variables,
            existing_npc_names: npcs.map((n) => n.name),
            scene_prose: sceneText,
          }),
        },
      ],
    });

    const parsed = parseJsonFromLlmOutput<{
      inferred_variables?: Record<string, any>;
      present_npcs?: Array<Record<string, unknown>>;
      offscreen_sectors?: Array<{
        location?: string;
        npc?: Record<string, unknown>;
        initial_beat?: string;
        ripple_effect?: string;
      }>;
    }>(raw, {});

    if (parsed.inferred_variables && typeof parsed.inferred_variables === "object") {
      const iv = parsed.inferred_variables;
      if (typeof iv.protagonist_age === "number" && iv.protagonist_age > 0) {
        world.protagonist.age = iv.protagonist_age;
        world.tracked_variables.custom.protagonist_age = iv.protagonist_age;
        if (world.protagonist.faceclaim) {
          world.protagonist.faceclaim = enforceFaceclaimLock(
            world.protagonist.faceclaim,
            world.protagonist.faceclaim,
            iv.protagonist_age < 18
          );
        }
      }
      if (
        (!world.protagonist.garments || world.protagonist.garments.length === 0) &&
        Array.isArray(iv.protagonist_garments) &&
        iv.protagonist_garments.length > 0
      ) {
        world.protagonist.garments = iv.protagonist_garments.map(String).filter(Boolean);
      }
      if (
        (!world.protagonist.accessories || world.protagonist.accessories.length === 0) &&
        Array.isArray(iv.protagonist_accessories)
      ) {
        world.protagonist.accessories = iv.protagonist_accessories.map(String).filter(Boolean);
      }
      if (!world.tracked_variables.macro_location && typeof iv.macro_location === "string" && iv.macro_location.trim()) {
        world.tracked_variables.macro_location = iv.macro_location.trim();
      }
      if (
        (!world.tracked_variables.micro_location || world.tracked_variables.micro_location === "Starting Scene") &&
        typeof iv.micro_location === "string" &&
        iv.micro_location.trim()
      ) {
        world.tracked_variables.micro_location = iv.micro_location.trim();
      }
      if (
        (!world.tracked_variables.weather || world.tracked_variables.weather === "Clear sky") &&
        typeof iv.weather === "string" &&
        iv.weather.trim()
      ) {
        world.tracked_variables.weather = iv.weather.trim();
      }
    }

    if (Array.isArray(parsed.present_npcs)) {
      for (const rawNpc of parsed.present_npcs) {
        if (!rawNpc || !rawNpc.name) continue;
        const nameStr = String(rawNpc.name).trim();
        if (nameStr.toLowerCase() === (world.protagonist.name || "").toLowerCase()) continue;
        const existing = npcs.find((n) => n.name.toLowerCase() === nameStr.toLowerCase());
        if (existing) {
          existing.location_state.is_present = true;
          existing.location_state.current_location = world.tracked_variables.micro_location || "Starting Scene";
          if (typeof rawNpc.current_position === "string" && rawNpc.current_position.trim()) {
            existing.visual_state.current_position = rawNpc.current_position.trim();
          }
        } else {
          const card = buildNpcCardFromRawLlmObject(
            rawNpc,
            world.tracked_variables.micro_location || "Starting Scene",
            true,
            npcs.map((npc) => npc.id)
          );
          npcs.unshift(card);
          wfLog("NPC-SPAWN", "info", `Generated Present NPC "${card.name}" (${card.faceclaim}) at "${card.location_state.current_location}"`);
        }
      }
    }

    let nextEvId = (events.at(-1)?.id ?? 100) + 1;
    if (Array.isArray(parsed.offscreen_sectors)) {
      for (const sector of parsed.offscreen_sectors) {
        if (!sector || !sector.location || !sector.npc || !sector.npc.name) continue;
        const locName = String(sector.location).trim();
        const npcName = String(sector.npc.name).trim();
        if (npcName.toLowerCase() === (world.protagonist.name || "").toLowerCase()) continue;

        let actorCard = npcs.find((n) => n.name.toLowerCase() === npcName.toLowerCase());
        if (!actorCard) {
          actorCard = buildNpcCardFromRawLlmObject(
            { ...sector.npc, current_location: locName, is_present: false },
            locName,
            false,
            npcs.map((npc) => npc.id)
          );
          npcs.push(actorCard);
          wfLog("OFFSCREEN-SPAWN", "info", `Generated Off-Screen Location "${locName}" & NPC "${actorCard.name}" (${actorCard.faceclaim})`);
        } else if (!actorCard.location_state.is_present) {
          actorCard.location_state.current_location = locName;
        }

        const beatText = String(sector.initial_beat || "").trim();
        const rippleText = String(sector.ripple_effect || "").trim();
        if (beatText && !events.some((e) => e.scope === "offscreen" && e.location === locName)) {
          const fullContent = `${beatText}${rippleText ? ` [🌊 World Ripple: ${rippleText}]` : ""}`;
          actorCard.location_state.current_activity = fullContent;
          actorCard.psychology.agenda_progress_steps = [
            ...(actorCard.psychology.agenda_progress_steps || []),
            `Step 1 (${world.tracked_variables.ingame_datetime}): ${fullContent}`,
          ];
          events.push({
            id: nextEvId++,
            turn_id: session.chatHistory.length,
            branch_id: session.branchId,
            scope: "offscreen",
            event_type: "offscreen_location_simulation",
            content: fullContent,
            present_npcs: [actorCard.id],
            location: locName,
            ingame_date: world.tracked_variables.ingame_datetime,
          });
        }
      }
    }

    // Sync blueprint card's seed_npcs if this session's World Card had none
    const blueprint = worldCardsLibrary.get(session.worldCardId) || worldCardsLibrary.get(world.id);
    if (blueprint && (!blueprint.seed_npcs || blueprint.seed_npcs.length === 0)) {
      blueprint.seed_npcs = structuredClone(npcs);
    }
    world.seed_npcs = structuredClone(npcs);
    saveUserStoreToDisk();
  } catch (err) {
    wfLog("LLM-BOOTSTRAP", "warn", `Roleplay Cast & Off-Screen World bootstrap error: ${(err as Error).message}`);
  }
}

/**
 * Compiles a 1:1 faithful, hyper-detailed visual scene prompt representing the EXACT current scene prose,
 * room architecture, lighting, props, and EVERY present character's exact pose, action, real-actor likeness, and attire.
 */
async function compileOneToOneSceneImagePrompt(params: {
  session: WorldSessionState;
  targetTurn?: ChatTurn | null;
}): Promise<string> {
  const { session, targetTurn } = params;
  const { world, npcs } = session;
  ensureOffscreenWorldLocationsAndActors(world, npcs);

  const sceneProse = (targetTurn?.assistant_prose || world.first_message || "").trim();
  const userAction = (targetTurn?.user_input || "").trim();

  // If no present NPCs have been extracted yet for this scene, extract them from the prose first so they ALWAYS appear in the image!
  if (npcs.filter((n) => n.location_state.is_present).length === 0 && sceneProse) {
    await extractPresentNpcsFromSceneWithLLM(world, npcs, sceneProse);
  }

  const presentNpcs = npcs.filter((n) => n.location_state.is_present);
  const p = world.protagonist;

  const protagonistSheet = {
    name: p.name || "Protagonist",
    likeness: p.faceclaim || "lead actor",
    age: p.age,
    gender: p.gender || "person",
    skin: p.ethnicity || "natural skin tone",
    build: p.height_build || "proportional build",
    hair: p.hair || "styled hair",
    eyes: p.eyes || "expressive eyes",
    marks: p.distinguishing_marks || "none",
    clothes: (p.garments || []).map(stripGarmentMetadataNoise).join(", ") || "scene attire",
    accessories: (p.accessories || []).map(stripGarmentMetadataNoise).join(", "),
  };

  const presentNpcSheets = presentNpcs.map((n) => ({
    name: n.name,
    likeness: n.faceclaim,
    age: n.age,
    gender: n.gender,
    skin: n.ethnicity,
    build: n.physical.height_build,
    hair: n.physical.hair,
    eyes: n.physical.eyes,
    facial_features: n.physical.facial_features,
    clothes: (n.visual_state.garments || []).map(stripGarmentMetadataNoise).join(", "),
    accessories: (n.visual_state.accessories || []).map(stripGarmentMetadataNoise).join(", "),
    spatial_position_and_pose: n.visual_state.current_position,
  }));

  const cleanProseExcerpt = sceneProse
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .slice(-4)
    .join(" ")
    .slice(0, 320);

  const totalPeopleCount = 1 + presentNpcSheets.length;
  const numberedCharDescriptions = [
    `(1) ${protagonistSheet.name} (${protagonistSheet.age}-year-old ${protagonistSheet.gender}, likeness of ${protagonistSheet.likeness}, ${protagonistSheet.build}, ${protagonistSheet.hair}, ${protagonistSheet.eyes}, wearing ${protagonistSheet.clothes}${protagonistSheet.accessories ? `, with ${protagonistSheet.accessories}` : ""})`,
    ...presentNpcSheets.map(
      (n, idx) =>
        `(${idx + 2}) ${n.name} (${n.age}-year-old ${n.gender}, likeness of ${n.likeness}, ${n.build}, ${n.hair}, ${n.facial_features}, wearing ${n.clothes}${n.accessories ? `, holding/wearing ${n.accessories}` : ""}, ${n.spatial_position_and_pose})`
    ),
  ].join("; ");

  let compiledScenePrompt = `Wide-angle 16:9 cinematic live-action ensemble film still showing ${totalPeopleCount} ${totalPeopleCount === 1 ? "person" : "people"} together inside ${world.tracked_variables.micro_location || "the scene"} (${world.tracked_variables.macro_location || world.name}), ${world.tracked_variables.weather}. Characters visibly in frame: ${numberedCharDescriptions}. Scene action: ${cleanProseExcerpt}. Photorealistic 35mm anamorphic cinematography, deep depth of field so all ${totalPeopleCount} characters in the room are clearly visible in frame.`;

  if (providerSettings.useLiveLLM && providerSettings.utilityAgent.apiKey) {
    try {
      const rawDirector = await callLlmResilient({
        config: providerSettings.utilityAgent,
        label: "1:1 Scene Visual Director",
        messages: [
          {
            role: "system",
            content: `You are a Master 1:1 Visual Scene Director for a photorealistic widescreen (16:9) diffusion model (Flux / SDXL).
Your job is to convert the EXACT current scene prose + character visual sheets into a single, cohesive, 140-190 word visual image prompt that renders a 1:1 faithful representation of the room and EVERY character present in the scene.
CRITICAL MULTI-CHARACTER VISIBILITY RULES:
1. There are EXACTLY ${totalPeopleCount} characters physically present in this room right now: ${[protagonistSheet.name, ...presentNpcSheets.map((n) => n.name)].join(", ")}.
2. You MUST include and visually describe EVERY SINGLE ONE of these ${totalPeopleCount} characters in the image prompt! NEVER omit any present NPC!
3. Start the prompt with: "Wide-angle 16:9 cinematic ensemble film still showing ${totalPeopleCount} people inside ${world.tracked_variables.micro_location || "the room"}:" followed by the room architecture, lighting, weather, and key props from "current_scene_prose", and then explicitly describe each of the ${totalPeopleCount} characters — their real-actor likeness ("likeness of <faceclaim>"), age, build, hair, clothing colors/fabrics, and their exact physical pose/action in the room right now from "current_scene_prose".
4. NEVER output database labels, pipes "|", brackets "[", "]", or clothing size tags ("size XL", "unbranded").
5. Output ONLY the final prompt text (no markdown, no quotes, no preamble).`,
          },
          {
            role: "user",
            content: JSON.stringify({
              total_characters_in_frame: totalPeopleCount,
              location: `${world.tracked_variables.micro_location}, ${world.tracked_variables.macro_location}`,
              datetime: world.tracked_variables.ingame_datetime,
              weather_and_lighting: world.tracked_variables.weather,
              latest_user_action: userAction || null,
              current_scene_prose: sceneProse,
              protagonist: protagonistSheet,
              present_npcs_must_all_appear_in_image: presentNpcSheets,
            }),
          },
        ],
      });
      const cleaned = rawDirector
        .replace(/^["'`]+|["'`]+$/g, "")
        .replace(/\[|\]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned.length > 60) {
        compiledScenePrompt = cleaned;
      }
    } catch (err) {
      wfLog("VISUAL-1TO1", "warn", `1:1 Visual Director LLM error, using ensemble baseline: ${(err as Error).message}`);
    }
  }

  // Programmatic Guarantee: Verify that EVERY present NPC is actually described in compiledScenePrompt!
  // If the LLM omitted any present NPC, append their full visual + spatial position so Flux/SDXL renders them in the scene!
  const lowerPrompt = compiledScenePrompt.toLowerCase();
  const missingNpcSnippets: string[] = [];
  for (const n of presentNpcSheets) {
    const firstName = n.name.split(/\s+/)[0].toLowerCase();
    const faceFirst = n.likeness.split(/\s+/)[0].toLowerCase();
    if (!lowerPrompt.includes(firstName) && !lowerPrompt.includes(faceFirst)) {
      missingNpcSnippets.push(
        `${n.name} (${n.age}-year-old ${n.gender}, likeness of ${n.likeness}, ${n.build}, ${n.hair}, ${n.facial_features}, wearing ${n.clothes}${n.accessories ? `, with ${n.accessories}` : ""}, ${n.spatial_position_and_pose})`
      );
    }
  }
  if (missingNpcSnippets.length > 0) {
    compiledScenePrompt = `Wide-angle ensemble shot showing all ${totalPeopleCount} people in the room. ${compiledScenePrompt} Also clearly visible in the same room: ${missingNpcSnippets.join("; ")}.`;
  }

  wfLog("VISUAL-1TO1", "info", `Compiled 1:1 Scene Image Prompt (${compiledScenePrompt.length} chars, ${presentNpcs.length + 1} characters in frame)`, {
    microLocation: world.tracked_variables.micro_location,
    presentCharacters: [p.name, ...presentNpcs.map((n) => n.name)],
    compiledScenePrompt,
  });

  return compiledScenePrompt;
}

/**
 * Ensures any characters physically present in the Opening Scene or latest prose are extracted by the LLM and marked is_present: true.
 */
async function extractPresentNpcsFromSceneWithLLM(
  world: WorldCard,
  npcs: NPCCard[],
  sceneText: string
): Promise<NPCCard[]> {
  ensureOffscreenWorldLocationsAndActors(world, npcs);
  if (!providerSettings.useLiveLLM || !providerSettings.utilityAgent.apiKey || !sceneText.trim()) {
    return [];
  }
  const knownNames = [world.protagonist.name, ...npcs.map((n) => n.name)].filter(Boolean);
  try {
    const raw = await callLlmResilient({
      config: providerSettings.utilityAgent,
      jsonMode: true,
      label: "Scene NPC Extractor",
      messages: [
        {
          role: "system",
          content: `You are the Scene Character Extractor Agent. Read "scene_text" and identify EVERY character (other than the protagonist "${world.protagonist.name}") who is physically PRESENT inside the current scene right now (including family members, companions, guards, creatures, or newly arriving figures mentioned in the text).
For any character already in "known_npc_names" who is physically present in "scene_text", list their name in "present_existing_names".
For any character physically in "scene_text" who is NOT yet in "known_npc_names", output a full, concrete character object in "new_present_npcs" (give concrete height/build, hair length/color/style, facial anatomy, real actor faceclaim, specific garments with color/fabric worn in this scene, and exact position/action in the scene).
Return ONLY valid JSON:
{
  "present_existing_names": string[],
  "new_present_npcs": [
    {
      "name": string,
      "age": number,
      "gender": "male" | "female",
      "ethnicity": string,
      "faceclaim": string,
      "height_build": string,
      "hair": string,
      "eyes": string,
      "facial_features": string,
      "distinguishing_marks": string,
      "garments": string[],
      "accessories": string[],
      "current_position": string,
      "bio": string,
      "personality": string,
      "voice_and_tics": string,
      "private_agenda": string
    }
  ]
}`,
        },
        {
          role: "user",
          content: JSON.stringify({
            world_name: world.name,
            world_description: world.description,
            protagonist_name: world.protagonist.name,
            micro_location: world.tracked_variables.micro_location,
            known_npc_names: knownNames,
            scene_text: sceneText,
          }),
        },
      ],
    });
    const parsed = parseJsonFromLlmOutput<{
      present_existing_names?: string[];
      new_present_npcs?: Array<Record<string, unknown>>;
    }>(raw, {});

    if (Array.isArray(parsed.present_existing_names)) {
      for (const name of parsed.present_existing_names) {
        const match = npcs.find((n) => n.name.toLowerCase().includes(String(name).toLowerCase()));
        if (match) {
          match.location_state.is_present = true;
          match.location_state.current_location = world.tracked_variables.micro_location;
        }
      }
    }

    const newlyAdded: NPCCard[] = [];
    if (Array.isArray(parsed.new_present_npcs)) {
      for (const rawNpc of parsed.new_present_npcs) {
        if (!rawNpc || !rawNpc.name) continue;
        const nameStr = String(rawNpc.name).trim();
        if (nameStr.toLowerCase() === (world.protagonist.name || "").toLowerCase()) continue;
        const exists = npcs.find((n) => n.name.toLowerCase() === nameStr.toLowerCase());
        if (exists) {
          exists.location_state.is_present = true;
          exists.location_state.current_location = world.tracked_variables.micro_location;
          if (typeof rawNpc.current_position === "string" && rawNpc.current_position.trim()) {
            exists.visual_state.current_position = rawNpc.current_position.trim();
          }
          continue;
        }
        const spawned = buildNpcCardFromRawLlmObject(
          rawNpc,
          world.tracked_variables.micro_location || "Starting Scene",
          true,
          npcs.map((npc) => npc.id)
        );
        npcs.push(spawned);
        newlyAdded.push(spawned);
        wfLog("NPC-SPAWN", "info", `Extracted & spawned present NPC "${spawned.name}" (faceclaim: ${spawned.faceclaim}) at ${world.tracked_variables.micro_location}`);
      }
    }
    return newlyAdded;
  } catch (err) {
    wfLog("NPC-EXTRACT", "warn", `Scene NPC extraction warning: ${(err as Error).message}`);
    return [];
  }
}

async function generateLiveSceneImageOnTheFly(
  txt2imgPrompt: string,
  fallbackUrl: string
): Promise<string> {
  lastImageProviderError = "";
  if (providerSettings.imageProviderType !== "svg_preview") {
    try {
      const imgConfig: ImageProviderConfig =
        providerSettings.imageProviderType === "fal"
          ? {
              provider: "fal",
              apiKey: providerSettings.falApiKey,
              endpoint: providerSettings.falEndpoint,
            }
          : providerSettings.imageProviderType === "graydient"
            ? {
                provider: "graydient",
                apiKey: providerSettings.graydientApiKey,
                workflowSlug: providerSettings.graydientWorkflow,
              }
            : {
                provider: "comfyui",
                baseUrl: providerSettings.comfyBaseUrl,
                workflowApiJson: {},
              };
      const liveImg = await generateSceneImage(imgConfig, {
        positivePrompt: txt2imgPrompt,
        width: 1280,
        height: 720,
      });
      if (liveImg.imageUrl) return liveImg.imageUrl;
    } catch (err) {
      lastImageProviderError = (err as Error)?.message || String(err);
      wfLog("IMAGE-ERROR", "error", `Configured image provider error: ${lastImageProviderError}`);
    }
  }
  return fallbackUrl;
}

// ============================================================================
// Core Turn & Time-Advance Execution (Works Deterministically OR with Live LLMs)
// ============================================================================
const REAL_ACTOR_POOL = [
  { name: "Saoirse Ronan (younger)", gender: "female", minor: true },
  { name: "Thomas Brodie-Sangster (younger)", gender: "male", minor: true },
  { name: "Eva Green", gender: "female", minor: false },
  { name: "Mads Mikkelsen", gender: "male", minor: false },
  { name: "Wagner Moura", gender: "male", minor: false },
  { name: "Ana de Armas", gender: "female", minor: false },
];

async function runSimulationTurn(params: {
  session: WorldSessionState;
  userInput: string;
  isTimeAdvanceButton?: boolean;
  forcedMinutes?: number;
  timeAdvanceLabel?: string;
}) {
  const { session, userInput, isTimeAdvanceButton, forcedMinutes, timeAdvanceLabel } = params;
  const { world, npcs, events, chatHistory } = session;
  const nextTurnId = chatHistory.length + 1;

  wfLog("TURN-START", "info", `Starting Turn #${nextTurnId} in "${world.name}" · Input: "${userInput.slice(0, 120)}"`, {
    turnId: nextTurnId,
    sessionId: session.sessionId,
    userInput,
    provider: providerSettings.chatAgent.provider,
    model: providerSettings.chatAgent.model,
  });

  // Ensure both Present Scene NPCs (from first_message / scene) and Off-Screen Locations are generated by the LLM from the roleplay BEFORE building the 9-Slot Prompt Stack!
  await bootstrapWorldCastAndLocationsWithLLM(session);
  if (npcs.filter((n) => n.location_state.is_present).length === 0) {
    await extractPresentNpcsFromSceneWithLLM(
      world,
      npcs,
      chatHistory.at(-1)?.assistant_prose || world.first_message || ""
    );
  }

  // 1. Pre-Turn Analysis: Action Costs, Beats, Garment Changes
  const actionAnalysis = calculateRealisticActionCost(userInput);
  const elapsedMinutes = forcedMinutes ?? actionAnalysis.elapsedMinutes;

  // Check if user removed or put on a garment
  const removeMatch = userInput.match(/\b(?:take off|remove|shed|drop)\s+(?:my\s+)?([a-z0-9\s-]+?)(?:,|\.|and|then|$)/i);
  if (removeMatch) {
    const targetWord = removeMatch[1].trim().toLowerCase();
    world.protagonist.garments = world.protagonist.garments.filter(
      (g) => !g.toLowerCase().includes(targetWord)
    );
    world.protagonist.accessories = world.protagonist.accessories.filter(
      (a) => !a.toLowerCase().includes(targetWord)
    );
  }

  // Check if user moved to a known NPC's location or invited an NPC into the scene
  for (const npc of npcs) {
    const firstName = npc.name.split(" ")[0].toLowerCase();
    if (
      userInput.toLowerCase().includes(firstName) ||
      userInput.toLowerCase().includes(npc.location_state.current_location.toLowerCase())
    ) {
      npc.location_state.is_present = true;
      npc.location_state.current_location = world.tracked_variables.micro_location;
    }
  }
  let newlySpawnedNpc: NPCCard | null = null;
  const canGenerateNpcFromInputOffline = !providerSettings.useLiveLLM || !providerSettings.chatAgent.apiKey;
  const mentionedNpcName = canGenerateNpcFromInputOffline
    ? extractNewNpcName(userInput, [world.protagonist.name, ...npcs.map((npc) => npc.name)])
    : null;
  if (mentionedNpcName) {
    newlySpawnedNpc = buildNpcCardFromRawLlmObject(
      { name: mentionedNpcName, gender: inferNpcGender(mentionedNpcName) },
      world.tracked_variables.micro_location || "Starting Scene",
      true,
      npcs.map((npc) => npc.id)
    );
    npcs.push(newlySpawnedNpc);
    wfLog("NPC-SPAWN", "info", `Created offline NPC "${newlySpawnedNpc.name}" from the player's interaction target.`);
  }

  // 2. Compile 9-Slot Prompt Stack (including SillyTavern Lorebook evaluation)
  const queryTags = userInput
    .split(/\W+/)
    .filter((w) => w.length > 3)
    .slice(0, 6);

  const promptConfig: PromptStackConfig = {
    systemPromptTemplate: editablePrompts.systemPrompt,
    postHistoryPromptTemplate: editablePrompts.postHistoryPrompt,
    macroStorySummary: session.macroStorySummary,
    activeThreadsLedger: session.activeThreadsLedger,
    authorsNote: session.authorsNote,
    authorsNoteDepth: session.authorsNoteDepth ?? 0,
    currentUserInput: userInput,
  };

  const compiledStack = buildPromptStack({
    world,
    npcs,
    recentEvents: events.filter((e) => e.scope === "onscreen").slice(-15),
    chatHistory,
    memoryQueryTags: queryTags,
    orderedPlayerBeats: actionAnalysis.beats,
    config: promptConfig,
  });

  // 3. Advance Clock & Update Qualitative Needs Ladders Realistically
  const prevDatePrefix = world.tracked_variables.ingame_datetime.split(",")[0].trim();
  const timeStep = advanceIngameDatetime(
    world.tracked_variables.ingame_datetime,
    world.tracked_variables.day_of_week,
    elapsedMinutes
  );
  world.tracked_variables.ingame_datetime = timeStep.datetime;
  world.tracked_variables.day_of_week = timeStep.dayOfWeek;

  // Update Vitals Ladders based on action + elapsed time
  const v = world.tracked_variables.vitals;
  const hungerSteps = actionAnalysis.ateFood ? -2 : elapsedMinutes >= 120 ? 1 : 0;
  const energySteps = actionAnalysis.slept ? -3 : elapsedMinutes >= 120 ? 1 : 0;
  const hygieneSteps = actionAnalysis.bathed
    ? -3
    : actionAnalysis.exercisedOrWalked && elapsedMinutes >= 30
      ? 1
      : 0;
  const bladderSteps = actionAnalysis.usedToilet ? -3 : actionAnalysis.ateFood || elapsedMinutes >= 90 ? 1 : 0;

  world.tracked_variables.vitals = sanitizeVitalsLadders(
    {
      hunger: stepLadder(v.hunger, ["Sated", "Full", "Peckish", "Hungry", "Ravenous", "Starving"], hungerSteps),
      energy: stepLadder(v.energy, ["Rested", "OK", "Tired", "Weary", "Collapsing"], energySteps),
      hygiene: stepLadder(v.hygiene, ["Fresh", "Clean", "OK", "Sweaty", "Filthy"], hygieneSteps),
      bladder_bowel: stepLadder(v.bladder_bowel, ["Fine", "Need", "Urgent", "Emergency"], bladderSteps),
      arousal: v.arousal,
      health: v.health,
    },
    v
  );

  // Enforce anti-omnipresence on NPCs
  ensureOffscreenWorldLocationsAndActors(world, npcs);

  // 4. Generate Prose (Live LLM if configured, else Rich Deterministic Simulation Engine)
  const presentNpcs = npcs.filter((n) => n.location_state.is_present);
  const offscreenNpcs = npcs.filter((n) => !n.location_state.is_present);

  // Group strictly off-screen NPCs by their off-screen location and rotate by least-recently simulated so locations vary dynamically!
  const offscreenLocationGroups = new Map<string, NPCCard[]>();
  for (const n of offscreenNpcs) {
    const loc = n.location_state.current_location || `${world.tracked_variables.macro_location} — Remote`;
    if (loc.toLowerCase().trim() === world.tracked_variables.micro_location.toLowerCase().trim()) continue;
    const grp = offscreenLocationGroups.get(loc) || [];
    grp.push(n);
    offscreenLocationGroups.set(loc, grp);
  }
  const allOffscreenEntries = Array.from(offscreenLocationGroups.entries());
  allOffscreenEntries.sort(([locA], [locB]) => {
    const lastA = [...events].reverse().find((e) => e.scope === "offscreen" && e.location === locA)?.id ?? 0;
    const lastB = [...events].reverse().find((e) => e.scope === "offscreen" && e.location === locB)?.id ?? 0;
    return lastA - lastB;
  });
  const activeOffscreenLocations = allOffscreenEntries.slice(0, 4);

  let assistantProse = "";
  let extractedOnscreenSummary = "";
  let extractedWitnessIds: string[] | null = null;
  let extractedOffscreenByLocation: Array<{
    location: string;
    event_summary: string;
    ripple_effect?: string;
    npc_ids?: string[];
    npc_name?: string;
    moved_to_location?: string;
    new_actor?: Record<string, unknown>;
  }> = [];

  if (providerSettings.useLiveLLM && providerSettings.chatAgent.apiKey) {
    syncActiveLlmCredentials();
    try {
      const rawChat = await callLlmResilient({
        config: providerSettings.chatAgent,
        label: `Turn #${nextTurnId} Narrator Chat Agent`,
        messages: [
          { role: "system", content: compiledStack.cachedStaticPrefix, cacheControl: true },
          { role: "system", content: compiledStack.dynamicContext },
          ...compiledStack.recentChatTurns.flatMap((t) => [
            { role: "user" as const, content: t.user_input },
            { role: "assistant" as const, content: t.assistant_prose },
          ]),
          {
            role: "user",
            content: `${userInput}\n\n---\n\n${compiledStack.postHistoryContext}\n\nIMPORTANT: Output ONLY the immersive third-person limited narrative prose and NPC dialogue for this turn. Do NOT output <details> blocks or meta-tags in the visible response (our dedicated Visual and Variable agents handle state extraction separately).`,
          },
        ],
      });
      assistantProse = rawChat
        .replace(/<details[\s\S]*?<\/details>/gi, "")
        .replace(/^\s*---\s*$/gm, "")
        .trim();
    } catch (chatErr) {
      wfLog("TURN-ERROR", "error", `Narrator LLM failed on Turn #${nextTurnId}: ${(chatErr as Error).message}`);
      throw chatErr;
    }

    // Live Post-Turn Visual + Variable + Scene NPC Extractor + Dynamic Multi-Location Off-Screen Simulator Pass
    try {
      const stateUpdateRaw = await callLlmResilient({
        config: providerSettings.utilityAgent,
        jsonMode: true,
        label: `Turn #${nextTurnId} Post-Turn State, NPC & Off-Screen Agent`,
        messages: [
          {
            role: "system",
            content: `You are the combined Post-Turn Variable Updater, Visual State Tracker, Scene NPC Extractor, and Dynamic Multi-Location Off-Screen World Simulator Agent.
Given the World Description, Player Action, Narrator Prose, Present NPCs, and Off-Screen Locations, return ONLY valid JSON:
{
  "elapsed_minutes": number (realistic minutes elapsed in this turn: 1-3 for quick dialogue/reaction, 4-8 for moving rooms, 15-30 for meals),
  "protagonist_age": number (current age of the protagonist — increment if their birthday/midnight passed or years elapsed!),
  "micro_location": string (current specific room/spot),
  "weather": string (current atmosphere, lighting, and weather),
  "protagonist_garments": string[] (full list of garments currently worn by the protagonist with explicit colour and fabric),
  "protagonist_accessories": string[] (accessories/items currently worn or held by the protagonist with explicit colour),
  "custom_variables": object (updated key/value pairs for tracked custom variables),
  "onscreen_event_summary": string (2-sentence factual narrative summary of what actually happened in this turn in the protagonist's scene),
  "witnessed_by_npc_ids": string[] (IDs of present NPCs who actually perceived the observable events in the room),
  "present_npc_positions": object (map of present NPC name -> their updated exact physical pose, position, and action in the room right now from narrator_prose),
  "new_npcs": [
    {
      "name": string (Scan narrator_prose for ANY character in the scene who is NOT yet in already_known_npc_names — e.g. someone who just arrived, spoke, or is in the room!),
      "age": number,
      "gender": "male" | "female",
      "ethnicity": string,
      "faceclaim": string (mandatory real actor/actress name),
      "height_build": string (concrete height and build),
      "hair": string (concrete color, length, texture, and style),
      "eyes": string (concrete eye color and shape),
      "facial_features": string (concrete facial anatomy),
      "distinguishing_marks": string,
      "garments": string[] (explicit colour and fabric for every piece),
      "accessories": string[],
      "current_position": string (exact pose and position in the room right now),
      "bio": string,
      "personality": string,
      "voice_and_tics": string,
      "private_agenda": string,
      "is_present": boolean (true if physically in the protagonist's current room/scene; false if off-screen),
      "current_location": string
    }
  ],
  "offscreen_location_events": [
    {
      "location": string (Name of the off-screen location in THIS universe. CRITICAL: Generate 3 to 4 off-screen beats total, and make at least 1-2 of them BRAND-NEW lore-accurate off-screen locations in this world so off-screen locations dynamically expand and never repeat static places!),
      "npc_ids": string[] (IDs of existing off-screen NPCs at this location, if any),
      "npc_name": string (Name of the primary off-screen NPC acting at this location),
      "moved_to_location": string (OPTIONAL: if an existing off-screen NPC traveled to a new location in this world during this turn, put their new location name here!),
      "new_actor": {
        "name": string,
        "age": number,
        "gender": "male" | "female",
        "ethnicity": string,
        "faceclaim": string,
        "height_build": string,
        "hair": string,
        "eyes": string,
        "facial_features": string,
        "distinguishing_marks": string,
        "garments": string[],
        "accessories": string[],
        "bio": string,
        "personality": string,
        "voice_and_tics": string,
        "private_agenda": string
      } (Include "new_actor" whenever this off-screen beat takes place at a brand-new location with a character not yet in already_known_npc_names!),
      "event_summary": string (RICH 3-4 SENTENCE MINI-SCENE [60-100 words] at that off-screen location: include concrete physical sensory action, at least one line of in-character spoken dialogue in quotes "...", and a tangible consequence on the world! CRITICAL: Zero omniscience! Off-screen NPCs DO NOT know unseen events inside the protagonist's room!),
      "ripple_effect": string (1-sentence concrete ripple/consequence this off-screen beat sets in motion for the wider world)
    }
  ]
}`,
          },
          {
            role: "user",
            content: JSON.stringify({
              world_name: world.name,
              world_description: world.description,
              world_rules: world.world_rules,
              protagonist: {
                name: world.protagonist.name,
                current_age: world.protagonist.age,
                current_garments: world.protagonist.garments,
                current_accessories: world.protagonist.accessories,
              },
              tracked_variables: world.tracked_variables,
              already_known_npc_names: npcs.map((n) => n.name),
              present_npcs: presentNpcs.map((n) => ({
                id: n.id,
                name: n.name,
                bio: n.psychology.bio,
                private_agenda: n.psychology.private_agenda,
                current_location: n.location_state.current_location,
                current_position: n.visual_state.current_position,
              })),
              existing_offscreen_locations: activeOffscreenLocations.map(([loc, actors]) => ({
                location: loc,
                npcs_at_location: actors.map((a) => ({
                  id: a.id,
                  name: a.name,
                  bio: a.psychology.bio,
                  private_agenda: a.psychology.private_agenda,
                  last_activity: a.location_state.current_activity,
                })),
              })),
              user_input: userInput,
              narrator_prose: assistantProse,
            }),
          },
        ],
      });
      const parsedUpdate = parseJsonFromLlmOutput<Record<string, any>>(stateUpdateRaw, {});
      if (typeof parsedUpdate.onscreen_event_summary === "string" && parsedUpdate.onscreen_event_summary.trim()) {
        extractedOnscreenSummary = parsedUpdate.onscreen_event_summary.trim();
      }
      if (Array.isArray(parsedUpdate.witnessed_by_npc_ids)) {
        extractedWitnessIds = parsedUpdate.witnessed_by_npc_ids.map(String);
      }
      if (Array.isArray(parsedUpdate.offscreen_location_events)) {
        extractedOffscreenByLocation = parsedUpdate.offscreen_location_events;
      }
      if (parsedUpdate.present_npc_positions && typeof parsedUpdate.present_npc_positions === "object") {
        for (const [npcName, pos] of Object.entries(parsedUpdate.present_npc_positions)) {
          if (typeof pos !== "string" || !pos.trim()) continue;
          const matchedNpc = npcs.find((n) => n.name.toLowerCase().includes(npcName.toLowerCase()));
          if (matchedNpc) {
            matchedNpc.visual_state.current_position = pos.trim();
          }
        }
      }
      if (typeof parsedUpdate.protagonist_age === "number" && parsedUpdate.protagonist_age > 0) {
        world.protagonist.age = parsedUpdate.protagonist_age;
        world.tracked_variables.custom.protagonist_age = parsedUpdate.protagonist_age;
        world.protagonist.faceclaim = enforceFaceclaimLock(
          world.protagonist.faceclaim,
          world.protagonist.faceclaim,
          parsedUpdate.protagonist_age < 18
        );
      }
      if (typeof parsedUpdate.micro_location === "string" && parsedUpdate.micro_location.trim()) {
        world.tracked_variables.micro_location = parsedUpdate.micro_location.trim();
      }
      if (typeof parsedUpdate.weather === "string" && parsedUpdate.weather.trim()) {
        world.tracked_variables.weather = parsedUpdate.weather.trim();
      }
      if (Array.isArray(parsedUpdate.protagonist_garments) && parsedUpdate.protagonist_garments.length > 0) {
        world.protagonist.garments = enforceGarmentListSpecificity(
          parsedUpdate.protagonist_garments.map(String),
          world.protagonist.garments
        );
      }
      if (Array.isArray(parsedUpdate.protagonist_accessories)) {
        world.protagonist.accessories = enforceGarmentListSpecificity(
          parsedUpdate.protagonist_accessories.map(String),
          world.protagonist.accessories
        );
      }
      if (parsedUpdate.custom_variables && typeof parsedUpdate.custom_variables === "object") {
        const cleanedCustom = { ...parsedUpdate.custom_variables };
        delete cleanedCustom.ingame_datetime;
        world.tracked_variables.custom = {
          ...world.tracked_variables.custom,
          ...cleanedCustom,
        };
      }
      if (Array.isArray(parsedUpdate.new_npcs)) {
        for (const rawNpc of parsedUpdate.new_npcs) {
          if (!rawNpc || !rawNpc.name) continue;
          const nameStr = String(rawNpc.name).trim();
          if (nameStr.toLowerCase() === (world.protagonist.name || "").toLowerCase()) continue;
          const existing = npcs.find(
            (n) => n.name.toLowerCase() === nameStr.toLowerCase()
          );
          const isPres = rawNpc.is_present !== false;
          if (!existing) {
            const spawned = buildNpcCardFromRawLlmObject(
              rawNpc,
              isPres
                ? world.tracked_variables.micro_location
                : String(rawNpc.current_location || `${world.tracked_variables.macro_location} — Sector`),
              isPres,
              npcs.map((npc) => npc.id)
            );
            npcs.push(spawned);
            if (isPres) presentNpcs.push(spawned);
            else offscreenNpcs.push(spawned);
            newlySpawnedNpc = spawned;
            wfLog("NPC-SPAWN", "info", `Post-Turn Agent spawned ${isPres ? "Present" : "Off-Screen"} NPC "${spawned.name}" (${spawned.faceclaim}) at "${spawned.location_state.current_location}"`);
          } else if (isPres) {
            existing.location_state.is_present = true;
            existing.location_state.current_location = world.tracked_variables.micro_location;
            if (typeof rawNpc.current_position === "string" && rawNpc.current_position.trim()) {
              existing.visual_state.current_position = rawNpc.current_position.trim();
            }
            if (!presentNpcs.some((p) => p.id === existing.id)) {
              presentNpcs.push(existing);
            }
          }
        }
      }
    } catch (err) {
      wfLog("TURN-WARN", "warn", `Post-turn state extraction error: ${(err as Error).message}`);
    }
  } else {
    // Offline Test Fallback (used only when WF_OFFLINE_TEST=1 or no API key is configured)
    const beatParagraphs = actionAnalysis.beats.map((beat, idx) => {
      const leadNpc = presentNpcs[idx % Math.max(1, presentNpcs.length)];
      if (isTimeAdvanceButton) {
        return `Time moves across ${world.tracked_variables.micro_location} in palpable, measured increments (${timeAdvanceLabel ?? `+${elapsedMinutes} min`}). The quality of light shifts toward ${timeStep.periodOfDay} as ${world.tracked_variables.weather.toLowerCase()}. Every ambient detail registers with physical weight: the subtle cooling of surfaces, the steady rhythm of breathing, and the shifting sensation of bodily needs (${world.tracked_variables.vitals.hunger.toLowerCase()} stomach, ${world.tracked_variables.vitals.energy.toLowerCase()} limbs).`;
      }
      if (leadNpc) {
        return `Inside ${world.tracked_variables.micro_location}, the air carries the cool texture of ${world.tracked_variables.weather.toLowerCase()}. As ${world.protagonist.name} acts (${beat}), ${leadNpc.name} (${leadNpc.psychology.voice_and_tics.toLowerCase()}) shifts position (${leadNpc.visual_state.current_position}) and responds in character, leaving the next decision entirely in ${world.protagonist.pov_anchor}'s hands.`;
      }
      return `Inside ${world.tracked_variables.micro_location}, ${world.protagonist.name} moves quickly (${beat}). The ambient sounds of ${world.tracked_variables.weather.toLowerCase()} fill the space as the clock reaches ${timeStep.datetime} (${timeStep.periodOfDay}), awaiting ${world.protagonist.pov_anchor}'s next choice.`;
    });
    assistantProse = beatParagraphs.join("\n\n");
  }

  // 5. Extract On-Screen Turn Summary Event + Dynamic Off-Screen Location Events (including newly generated locations!)
  let nextEventId = (events.at(-1)?.id ?? 120) + 1;
  const newEvents: WorldEvent[] = [];

  const validWitnessIds =
    extractedWitnessIds && extractedWitnessIds.length > 0
      ? presentNpcs.filter((n) => extractedWitnessIds!.includes(n.id)).map((n) => n.id)
      : presentNpcs.map((n) => n.id);

  const onscreenEvent: WorldEvent = {
    id: nextEventId++,
    turn_id: nextTurnId,
    branch_id: session.branchId,
    scope: "onscreen",
    event_type: isTimeAdvanceButton ? "time_advance" : "scene_interaction",
    content:
      extractedOnscreenSummary ||
      (isTimeAdvanceButton
        ? `Time advanced by ${elapsedMinutes} minutes (${timeAdvanceLabel ?? "simulation"}) at ${world.tracked_variables.micro_location}.`
        : `At ${world.tracked_variables.micro_location}, ${assistantProse.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ")}`),
    present_npcs: validWitnessIds,
    location: world.tracked_variables.micro_location,
    ingame_date: world.tracked_variables.ingame_datetime,
  };
  newEvents.push(onscreenEvent);

  const offscreenBeatsText: string[] = [];

  if (extractedOffscreenByLocation.length > 0) {
    // Process EVERY off-screen location beat generated by the LLM (including brand-new locations & newly generated off-screen actors!)
    for (const item of extractedOffscreenByLocation) {
      if (!item || typeof item.event_summary !== "string" || !item.event_summary.trim()) continue;
      const rawLoc = String(item.moved_to_location || item.location || "").trim();
      if (!rawLoc || rawLoc.toLowerCase() === (world.tracked_variables.micro_location || "").toLowerCase().trim()) {
        continue;
      }

      // Resolve or spawn the off-screen NPC(s) acting at this location
      let actorsAtLoc: NPCCard[] = [];
      if (Array.isArray(item.npc_ids) && item.npc_ids.length > 0) {
        actorsAtLoc = npcs.filter((n) => !n.location_state.is_present && item.npc_ids!.includes(n.id));
      }
      if (actorsAtLoc.length === 0 && typeof item.npc_name === "string" && item.npc_name.trim()) {
        const byName = npcs.find((n) => n.name.toLowerCase() === item.npc_name!.trim().toLowerCase());
        if (byName && !byName.location_state.is_present) {
          actorsAtLoc = [byName];
        }
      }
      if (actorsAtLoc.length === 0 && item.new_actor && typeof item.new_actor === "object" && item.new_actor.name) {
        const newActorName = String(item.new_actor.name).trim();
        let existing = npcs.find((n) => n.name.toLowerCase() === newActorName.toLowerCase());
        if (!existing) {
          existing = buildNpcCardFromRawLlmObject(
            { ...item.new_actor, current_location: rawLoc, is_present: false },
            rawLoc,
            false,
            npcs.map((npc) => npc.id)
          );
          npcs.push(existing);
          wfLog("OFFSCREEN-SPAWN", "info", `Dynamically generated new Off-Screen Location "${rawLoc}" & NPC "${existing.name}" (${existing.faceclaim})`);
        }
        if (!existing.location_state.is_present) {
          actorsAtLoc = [existing];
        }
      }
      if (actorsAtLoc.length === 0 && typeof item.npc_name === "string" && item.npc_name.trim()) {
        const spawnedActor = buildNpcCardFromRawLlmObject(
          {
            name: item.npc_name.trim(),
            current_location: rawLoc,
            is_present: false,
            bio: `Operating at ${rawLoc}.`,
            private_agenda: item.ripple_effect || `Advance operations at ${rawLoc}.`,
          },
          rawLoc,
          false,
          npcs.map((npc) => npc.id)
        );
        npcs.push(spawnedActor);
        actorsAtLoc = [spawnedActor];
        wfLog("OFFSCREEN-SPAWN", "info", `Dynamically generated new Off-Screen Location "${rawLoc}" & NPC "${spawnedActor.name}"`);
      }
      if (actorsAtLoc.length === 0) {
        const byLoc = npcs.filter(
          (n) => !n.location_state.is_present && n.location_state.current_location.toLowerCase() === String(item.location || "").toLowerCase()
        );
        if (byLoc.length > 0) actorsAtLoc = byLoc;
      }

      const primaryActor = actorsAtLoc[0];
      const lastLocEvent = [...events]
        .reverse()
        .find(
          (e) =>
            e.scope === "offscreen" &&
            (e.location === rawLoc ||
              e.location === item.location ||
              (primaryActor && e.present_npcs.includes(primaryActor.id)))
        );

      const offscreenEventContent =
        item.event_summary.trim() +
        (item.ripple_effect ? ` [🌊 World Ripple: ${item.ripple_effect}]` : "");

      for (const actor of actorsAtLoc) {
        const stepNum = (actor.psychology.agenda_progress_steps?.length ?? 0) + 1;
        actor.psychology.agenda_progress_steps = [
          ...(actor.psychology.agenda_progress_steps ?? []),
          `Step ${stepNum} (${timeStep.datetime}): ${offscreenEventContent}`,
        ];
        actor.location_state.current_location = rawLoc;
        actor.location_state.current_activity = offscreenEventContent;
      }

      const offscreenEv: WorldEvent = {
        id: nextEventId++,
        turn_id: nextTurnId,
        branch_id: session.branchId,
        scope: "offscreen",
        previous_event_id: lastLocEvent?.id,
        event_type: "offscreen_location_simulation",
        content: offscreenEventContent,
        present_npcs: actorsAtLoc.map((p) => p.id),
        location: rawLoc,
        ingame_date: world.tracked_variables.ingame_datetime,
      };
      newEvents.push(offscreenEv);
      offscreenBeatsText.push(
        `📍 ${rawLoc} (${actorsAtLoc.map((a) => a.name).join(", ") || "World Sector"}${
          lastLocEvent ? ` · Chain #${lastLocEvent.id}` : ""
        }): ${offscreenEventContent}`
      );
      wfLog("OFFSCREEN-SIM", "info", `Simulated dynamic off-screen beat #${offscreenEv.id} at "${rawLoc}" (${actorsAtLoc.map((a) => a.name).join(", ") || "Sector"})`);
    }
  } else {
    // Offline fallback only when LLM returned 0 offscreen items
    for (const [locName, actorsAtLoc] of activeOffscreenLocations) {
      const primaryActor = actorsAtLoc[0];
      if (!primaryActor) continue;
      const lastLocEvent = [...events]
        .reverse()
        .find((e) => e.scope === "offscreen" && (e.location === locName || e.present_npcs.includes(primaryActor.id)));
      const offscreenEventContent = `At ${locName}, ${primaryActor.name} advanced their current agenda (${primaryActor.psychology.private_agenda}). [🌊 World Ripple: Preparations at ${locName} progress.]`;
      const offscreenEv: WorldEvent = {
        id: nextEventId++,
        turn_id: nextTurnId,
        branch_id: session.branchId,
        scope: "offscreen",
        previous_event_id: lastLocEvent?.id,
        event_type: "offscreen_location_simulation",
        content: offscreenEventContent,
        present_npcs: actorsAtLoc.map((p) => p.id),
        location: locName,
        ingame_date: world.tracked_variables.ingame_datetime,
      };
      newEvents.push(offscreenEv);
      offscreenBeatsText.push(`📍 ${locName} (${actorsAtLoc.map((a) => a.name).join(", ")}): ${offscreenEventContent}`);
    }
  }

  events.push(...newEvents);

  // Consolidate High-Salience Protagonist Episodic Memories (every 2 on-screen events -> 1 agency-safe 1st-person memory)
  if (!Array.isArray(world.protagonist.unconsolidated_event_ids)) {
    world.protagonist.unconsolidated_event_ids = [];
  }
  if (!Array.isArray(world.protagonist.memories)) {
    world.protagonist.memories = [];
  }
  world.protagonist.unconsolidated_event_ids.push(onscreenEvent.id);
  if (world.protagonist.unconsolidated_event_ids.length >= 2) {
    const [pEvId1, pEvId2] = world.protagonist.unconsolidated_event_ids.splice(0, 2);
    const pEv1 = events.find((e) => e.id === pEvId1) || onscreenEvent;
    const pEv2 = events.find((e) => e.id === pEvId2) || onscreenEvent;
    const nextProtagMemId =
      Math.max(
        500,
        ...(world.protagonist.memories || []).map((m) => m.id)
      ) + 1;
    const dateOnly = pEv2.ingame_date.split(",")[0].trim();
    const protagMemContent = `On ${dateOnly} (${timeStep.periodOfDay}) at ${
      pEv2.location || world.tracked_variables.micro_location
    }: ${pEv1.content} Afterwards, ${pEv2.content}`;
    const protagTags = [
      dateOnly,
      timeStep.periodOfDay,
      pEv2.location || world.tracked_variables.micro_location,
      ...presentNpcs.map((n) => n.name),
    ].slice(0, 6);
    world.protagonist.memories.push({
      id: nextProtagMemId,
      npc_id: "char_protagonist",
      created_at_turn_id: nextTurnId,
      branch_id: session.branchId,
      source_event_ids: [pEv1.id, pEv2.id],
      content: protagMemContent,
      datetime: `${dateOnly} ${timeStep.periodOfDay}`,
      tags: protagTags,
      embedding: computeMemoryEmbedding(protagMemContent, protagTags),
    });
  }

  // 6. Run the 2-Event -> 1st-Person Subjective Memory Consolidator (for BOTH onscreen & offscreen NPCs!)
  const allEventsById = new Map<number, WorldEvent>(events.map((e) => [e.id, e]));
  const { generatedMemories } = await processEventsAndConsolidateMemories({
    turnId: nextTurnId,
    branchId: session.branchId,
    newEvents,
    allEventsById,
    npcs,
    nextMemoryIdStart: 600 + events.length * 10,
    synthesizeMemory: async ({ npc, events: [ev1, ev2], nextMemoryId }) => {
      if (providerSettings.useLiveLLM && providerSettings.utilityAgent.apiKey) {
        const raw = await callLLM({
          config: providerSettings.utilityAgent,
          jsonMode: true,
          messages: [
            {
              role: "system",
              content: `${editablePrompts.memorySynthesizer}\n\nCRITICAL GROUNDING & CHARACTER VOICE RULES:\n1. SPEECH, DIALECT & MATURITY LEVEL MANDATE: Write the 1st-person memory ("I...") in target_npc's EXACT personal voice, regional dialect/accent, vocabulary, and age/maturity level (see target_npc.voice_and_tics, target_npc.age, and target_npc.personality). For example, if target_npc has a thick West Country dialect (like Rubeus Hagrid), write in his phonetic vernacular ("Blimey, I bursts into the shack an' sees..."); if target_npc is a spoiled 11-year-old boy (like Dudley), write in an 11-year-old's panicked, self-centered childish voice; if target_npc is a pompous middle-class uncle or shrill anxious aunt, use their exact cadence and prejudices.\n2. RELATIONSHIP GROUNDING: Honor target_npc.bio and their exact pre-existing relationship to ${world.protagonist.name} and other characters. NEVER refer to a niece, nephew, child, or relative as a stranger.\n3. TIME ACCURACY: Use the exact time period "${timeStep.periodOfDay}" (${ev2.ingame_date}) — NEVER say "morning" if the timestamp is 00:00–05:59 (that is "night" / "just after midnight").\n4. ANTI-OMNISCIENCE: Only remember what target_npc personally perceived in source_events.`,
            },
            {
              role: "user",
              content: JSON.stringify({
                world_context: world.description,
                protagonist_name: world.protagonist.name,
                target_npc: {
                  id: npc.id,
                  name: npc.name,
                  age: npc.age,
                  bio: npc.psychology.bio,
                  personality: npc.psychology.personality,
                  voice_and_tics: npc.psychology.voice_and_tics,
                  private_agenda: npc.psychology.private_agenda,
                  recent_memories: npc.memories.slice(-2).map((m) => m.content),
                },
                time_of_day: `${ev2.ingame_date.split(",")[0].trim()} ${timeStep.periodOfDay}`,
                source_events: [ev1, ev2],
              }),
            },
          ],
        });
        const parsed = JSON.parse(raw || "{}");
        return {
          id: nextMemoryId,
          npc_id: npc.id,
          created_at_turn_id: nextTurnId,
          branch_id: session.branchId,
          source_event_ids: [ev1.id, ev2.id],
          content: parsed.content,
          datetime: `${ev2.ingame_date.split(",")[0].trim()} ${timeStep.periodOfDay}`,
          tags: parsed.tags ?? [ev1.event_type, ev2.event_type],
        };
      }

      // Deterministic 1st-person subjective synthesis matching Miguel's exact specification
      const dateOnly = ev2.ingame_date.split(",")[0].trim();
      const formatFromNpcPov = (txt: string) =>
        txt
          .replace(new RegExp(`^${npc.name}\\b`, "i"), "I")
          .replace(new RegExp(`\\bwith ${npc.name}\\b`, "gi"), "with me")
          .replace(new RegExp(`\\bask ${npc.name}\\b`, "gi"), "ask me")
          .replace(new RegExp(`\\bto ${npc.name}\\b`, "gi"), "to me")
          .replace(new RegExp(`\\b${npc.name}\\b`, "gi"), "me");

      return {
        id: nextMemoryId,
        npc_id: npc.id,
        created_at_turn_id: nextTurnId,
        branch_id: session.branchId,
        source_event_ids: [ev1.id, ev2.id],
        content: `On the ${timeStep.periodOfDay} of ${dateOnly}, I experienced two connected events at ${
          ev2.location ?? world.tracked_variables.micro_location
        }: first, ${formatFromNpcPov(ev1.content)} Then, ${formatFromNpcPov(
          ev2.content
        )} Keeping my goal in mind (${npc.psychology.private_agenda.slice(0, 55)}), I stayed alert.`,
        datetime: `${dateOnly} ${timeStep.periodOfDay}`,
        tags: [
          timeStep.periodOfDay,
          ev1.scope,
          ev2.location ?? world.tracked_variables.micro_location,
          npc.name.split(" ")[0].toLowerCase(),
        ],
      };
    },
    rollupCoreMemory: async ({ npc, batchToCompress }) => {
      return `Consolidated ${batchToCompress.length} memories (${batchToCompress[0].datetime} → ${
        batchToCompress.at(-1)!.datetime
      }): ${npc.name} navigated ${batchToCompress.map((m) => m.tags[0]).slice(0, 3).join(", ")}.`;
    },
  });

  // 7. End-of-Day or Overnight Sleep -> Generate 1st-Person NPC Diaries!
  let generatedDiaries: NPCDiaryEntry[] = [];
  if (timeStep.dayRolledOver || actionAnalysis.slept || elapsedMinutes >= 240) {
    generatedDiaries = await generateEndOfDayNpcDiaries({
      npcs,
      ingameDatePrefix: prevDatePrefix,
      turnId: nextTurnId,
      branchId: session.branchId,
      generateDiary: async ({ npc, dayMemories, ingameDate, nextDiaryId }) => {
        return {
          id: nextDiaryId,
          npc_id: npc.id,
          created_at_turn_id: nextTurnId,
          branchId: session.branchId,
          branch_id: session.branchId,
          ingame_date: `${ingameDate}, 23:30`,
          mood: npc.location_state.is_present ? "Attentive & Guarded" : "Focused & Restless",
          title: `Personal Journal — ${ingameDate}`,
          content: `Dear Diary — Today (${ingameDate}) left a lot on my mind. ${dayMemories
            .map((m) => m.content)
            .join(" ")} Tomorrow I have to keep pushing forward on my priority: ${
            npc.psychology.private_agenda
          }`,
          updated_private_agenda: npc.psychology.private_agenda,
          tags: ["diary", ingameDate, npc.name.split(" ")[0].toLowerCase()],
        } as NPCDiaryEntry;
      },
    });
  }

  // 8. Visual Agent Pass (Enforcing Faceclaims + Explicit Garment Colours + 1:1 Scene Prompt Compilation)
  world.protagonist.garments = enforceGarmentListSpecificity(
    world.protagonist.garments,
    world.protagonist.garments
  );
  for (const npc of presentNpcs) {
    npc.faceclaim = enforceFaceclaimLock(npc.faceclaim, npc.faceclaim, npc.is_minor);
    npc.visual_state.garments = enforceGarmentListSpecificity(
      npc.visual_state.garments,
      npc.visual_state.garments
    );
  }

  const visualLines = [
    formatCharacterVisualLine(world.protagonist, `at ${world.tracked_variables.micro_location}`),
    ...presentNpcs.map((n) => formatCharacterVisualLine(n)),
  ];

  const fallbackSvg = generateSvgSceneDataUrl({
    worldName: world.name,
    location: world.tracked_variables.micro_location,
    datetime: world.tracked_variables.ingame_datetime,
    weather: world.tracked_variables.weather,
    characters: [],
  });

  const npcThoughts = presentNpcs.map(
    (n) =>
      `💭 ${n.name}: "I need to see whether ${world.protagonist.pov_anchor} can actually be trusted with ${n.psychology.private_agenda.slice(0, 45).toLowerCase()}..."`
  );

  const turnRecord: ChatTurn = {
    turn_id: nextTurnId,
    branch_id: session.branchId,
    swipe_index: 0,
    user_input: isTimeAdvanceButton
      ? `⏩ [Advance Time: ${timeAdvanceLabel ?? `+${elapsedMinutes} min`}] ${userInput}`
      : userInput,
    assistant_prose: assistantProse,
    npc_thoughts: npcThoughts,
    offscreen_beats: offscreenBeatsText,
    image_url: chatHistory.at(-1)?.image_url || (session as { customInitialBanner?: string }).customInitialBanner || fallbackSvg,
    txt2img_prompt: "",
  };

  const txt2imgPrompt = await compileOneToOneSceneImagePrompt({
    session,
    targetTurn: turnRecord,
  });
  turnRecord.txt2img_prompt = txt2imgPrompt;

  session.hasStarted = true;
  session.lastPlayedAt = new Date().toISOString();
  chatHistory.push(turnRecord);

  // Trigger non-blocking background 1:1 scene image render if a live txt2img provider is configured
  if (providerSettings.imageProviderType !== "svg_preview" && process.env.WF_OFFLINE_TEST !== "1") {
    generateLiveSceneImageOnTheFly(txt2imgPrompt, fallbackSvg)
      .then((renderedUrl) => {
        if (renderedUrl && renderedUrl !== fallbackSvg) {
          turnRecord.image_url = renderedUrl;
          saveUserStoreToDisk();
          wfLog("IMAGE-TURN", "info", `Updated Turn #${nextTurnId} scene image asynchronously → ${renderedUrl}`);
        }
      })
      .catch((err) => {
        wfLog("IMAGE-TURN", "error", `Background Turn #${nextTurnId} image render error: ${(err as Error).message}`);
      });
  }

  // 9. Save Immutable Turn Snapshot for Swipe / Rollback / Worldline Branching
  session.snapshotStore.saveSnapshot({
    turnId: nextTurnId,
    branchId: session.branchId,
    world,
    npcs,
    macroStorySummary: session.macroStorySummary,
    activeThreadsLedger: session.activeThreadsLedger,
  });

  wfLog("TURN-DONE", "info", `Completed Turn #${nextTurnId} (+${elapsedMinutes}m · ${presentNpcs.length} present NPCs · ${activeOffscreenLocations.length} off-screen locations simulated)`);

  return {
    turn: turnRecord,
    elapsedMinutes,
    newEvents,
    generatedMemories,
    generatedDiaries,
    newlySpawnedNpc,
    activatedLorebookEntries: compiledStack.activatedLorebookEntries,
    visualLines,
  };
}

// ============================================================================
// HTTP Server & REST API
// ============================================================================
function buildClientState(session: WorldSessionState) {
  ensureOffscreenWorldLocationsAndActors(session.world, session.npcs);
  const compiledStack = buildPromptStack({
    world: session.world,
    npcs: session.npcs,
    recentEvents: session.events.filter((e) => e.scope === "onscreen").slice(-15),
    chatHistory: session.chatHistory,
    memoryQueryTags: [],
    config: {
      systemPromptTemplate: editablePrompts.systemPrompt,
      postHistoryPromptTemplate: editablePrompts.postHistoryPrompt,
      macroStorySummary: session.macroStorySummary,
      activeThreadsLedger: session.activeThreadsLedger,
      authorsNote: session.authorsNote,
      authorsNoteDepth: session.authorsNoteDepth ?? 0,
      currentUserInput: session.chatHistory.at(-1)?.user_input ?? "",
    },
  });

  const initialSceneBanner =
    (session as { customInitialBanner?: string }).customInitialBanner ||
    generateSvgSceneDataUrl({
      worldName: session.world.name,
      location: session.world.tracked_variables.micro_location,
      datetime: session.world.tracked_variables.ingame_datetime,
      weather: session.world.tracked_variables.weather,
      characters: [
        {
          name: session.world.protagonist.name,
          faceclaim: session.world.protagonist.faceclaim,
          isProtagonist: true,
        },
        ...session.npcs
          .filter((n) => n.location_state.is_present)
          .map((n) => ({ name: n.name, faceclaim: n.faceclaim })),
      ],
    });

  const characterVisualDescriptions: Record<string, string> = {
    protagonist: formatCharacterVisualLine(
      session.world.protagonist,
      `at ${session.world.tracked_variables.micro_location}`
    ),
  };
  for (const npc of session.npcs) {
    characterVisualDescriptions[npc.id] = formatCharacterVisualLine(npc);
  }

  const latestTurn = session.chatHistory.at(-1);
  const historyForLlm = latestTurn
    ? session.chatHistory.slice(-11, -1)
    : session.chatHistory.slice(-10);
  const activeUserInput = latestTurn?.user_input || "<Awaiting Player Action>";

  const fullLlmMessages = [
    {
      role: "system",
      slotLabel: "Slots [1–3] · System Prompt + World Card + Constant Lorebooks + Macro Story Summary (KV-Cached)",
      content: compiledStack.cachedStaticPrefix,
    },
    {
      role: "system",
      slotLabel: "Slots [4–5] · Present NPCs (Bio + Segregated 1st-Person Memories + Latest Diary) + Recent On-Screen Events",
      content: compiledStack.dynamicContext,
    },
    ...historyForLlm.flatMap((t) => [
      {
        role: "user",
        slotLabel: `Slot [6] · Chat History Turn #${t.turn_id} (Player Input)`,
        content: t.user_input,
      },
      {
        role: "assistant",
        slotLabel: `Slot [6] · Chat History Turn #${t.turn_id} (Narrator Response)`,
        content: t.assistant_prose,
      },
    ]),
    {
      role: "user",
      slotLabel: `Slots [7–9] · Current Player Input (${latestTurn ? `Turn #${latestTurn.turn_id}` : "Next Turn"}) + Author's Note + Depth Lorebooks + Tracked Variables + 3D Scene & Character Visual Lock + Post-History Instructions`,
      content: `${activeUserInput}\n\n---\n\n${compiledStack.postHistoryContext}\n\nIMPORTANT: Output ONLY the immersive third-person limited narrative prose and NPC dialogue for this turn. Do NOT output <details> blocks or meta-tags in the visible response (our dedicated Visual and Variable agents handle state extraction separately).`,
    },
  ];

  const fullConcatenatedContext = fullLlmMessages
    .map(
      (m, idx) =>
        `================================================================================\nMESSAGE #${idx + 1} [role: ${m.role.toUpperCase()}] — ${m.slotLabel}\n================================================================================\n${m.content}`
    )
    .join("\n\n");

  const queryContextText = [
    latestTurn?.user_input ?? "",
    latestTurn?.assistant_prose ?? "",
    session.world.tracked_variables.micro_location,
  ]
    .filter(Boolean)
    .join(" ");

  const npcMemoryRankings: Record<string, ReturnType<typeof rankNpcMemoriesHybrid>> = {};
  npcMemoryRankings["char_protagonist"] = rankNpcMemoriesHybrid({
    memories: session.world.protagonist.memories || [],
    queryText: queryContextText,
    queryTags: [
      session.world.tracked_variables.micro_location,
      session.world.protagonist.name.split(" ")[0],
    ],
    minInjected: 5,
    maxInjected: 7,
  });
  for (const npc of session.npcs) {
    npcMemoryRankings[npc.id] = rankNpcMemoriesHybrid({
      memories: npc.memories || [],
      queryText: queryContextText,
      queryTags: [session.world.tracked_variables.micro_location, npc.name.split(" ")[0]],
      minInjected: 5,
      maxInjected: 7,
    });
  }

  return {
    activeWorldId,
    activeLorebookId,
    lorebooksLibrary: Array.from(lorebookLibrary.values()),
    worldCardsLibrary: Array.from(worldCardsLibrary.values()).map((wc) => ({
      ...wc,
      activeChatCount: Array.from(sessions.values()).filter(
        (s) => s.worldCardId === wc.id && s.hasStarted
      ).length,
    })),
    initialSceneBanner,
    characterVisualDescriptions,
    npcMemoryRankings,
    graydientWorkflows: cachedGraydientWorkflows,
    availableWorlds: Array.from(sessions.values()).map((s) => ({
      id: s.sessionId || s.world.id,
      sessionId: s.sessionId || s.world.id,
      worldCardId: s.worldCardId || s.world.id,
      chatTitle: s.chatTitle || s.world.name,
      name: s.world.name,
      description: s.world.description,
      protagonistName: s.world.protagonist.name,
      protagonistFaceclaim: s.world.protagonist.faceclaim,
      location: `${s.world.tracked_variables.micro_location}, ${s.world.tracked_variables.macro_location}`,
      ingameDatetime: s.world.tracked_variables.ingame_datetime,
      turnCount: s.chatHistory.length,
      npcCount: s.npcs.length,
      lorebookCount: (s.world.lorebooks || []).length,
      hasStarted: s.hasStarted,
      lastPlayedAt: s.lastPlayedAt,
    })),
    world: session.world,
    npcs: session.npcs,
    events: session.events,
    chatHistory: session.chatHistory,
    authorsNote: session.authorsNote,
    authorsNoteDepth: session.authorsNoteDepth ?? 0,
    macroStorySummary: session.macroStorySummary,
    activeThreadsLedger: session.activeThreadsLedger,
    editablePrompts,
    providerSettings: {
      ...providerSettings,
      hasGraydientKey: Boolean(providerSettings.graydientApiKey),
      hasFalKey: Boolean(providerSettings.falApiKey),
      hasNanoGptKey: Boolean(providerSettings.nanoGptApiKey),
      hasOpenRouterKey: Boolean(providerSettings.openRouterApiKey),
      openRouterApiKey: providerSettings.openRouterApiKey ? "•••SET•••" : "",
      nanoGptApiKey: providerSettings.nanoGptApiKey ? "•••SET•••" : "",
      chatAgent: { ...providerSettings.chatAgent, apiKey: providerSettings.chatAgent.apiKey ? "•••SET•••" : "" },
      falApiKey: providerSettings.falApiKey ? "•••SET•••" : "",
      graydientApiKey: providerSettings.graydientApiKey ? "•••SET•••" : "",
    },
    systemLogsCount: systemLogsBuffer.length,
    voicePresets: DEFAULT_VOICE_PRESETS,
    compiledPromptPreview: {
      fullLlmMessages,
      fullConcatenatedContext,
      totalEstimatedTokens: Math.ceil(fullConcatenatedContext.length / 4),
      cachedStaticPrefix: compiledStack.cachedStaticPrefix,
      dynamicContext: compiledStack.dynamicContext,
      postHistoryContext: compiledStack.postHistoryContext,
      activatedLorebookEntries: compiledStack.activatedLorebookEntries,
      estimatedCachedTokens: Math.ceil(compiledStack.cachedStaticPrefix.length / 4),
      estimatedDynamicTokens: Math.ceil(
        (compiledStack.dynamicContext.length + compiledStack.postHistoryContext.length) / 4
      ),
      sentBreakdown: {
        presentNpcsInjected: session.npcs
          .filter((n) => n.location_state.is_present)
          .map((n) => {
            const ranked = npcMemoryRankings[n.id] || [];
            const injected = ranked.filter((r) => r.isInjected);
            return {
              id: n.id,
              name: n.name,
              totalMemoriesCount: n.memories.length,
              memoriesSentCount: injected.length,
              memoriesSent: injected.map((r) => r.memory),
            };
          }),
        onscreenEventsSent: session.events.filter((e) => e.scope === "onscreen").slice(-15),
        recentTurnsSentCount: Math.min(10, session.chatHistory.length),
      },
      withheldBreakdown: {
        offscreenNpcsExcluded: session.npcs
          .filter((n) => !n.location_state.is_present)
          .map((n) => ({
            id: n.id,
            name: n.name,
            location: n.location_state.current_location,
            privateAgenda: n.psychology.private_agenda,
            privateMemoriesCount: n.memories.length,
            reason: "NPC is off-screen (is_present=false) — private memories & agenda withheld from scene narrator to prevent omniscience.",
          })),
        offscreenEventsExcluded: session.events
          .filter((e) => e.scope === "offscreen")
          .map((e) => ({
            id: e.id,
            turn_id: e.turn_id,
            location: e.location,
            content: e.content,
            witnesses: e.present_npcs,
            reason: "Off-screen event (scope='offscreen') — withheld from on-screen scene prompt so protagonist & present NPCs cannot know unseen remote events.",
          })),
        olderEventsExcludedCount: Math.max(
          0,
          session.events.filter((e) => e.scope === "onscreen").length - 15
        ),
        olderChatTurnsExcludedCount: Math.max(0, session.chatHistory.length - 10),
        inactiveLorebookEntries: (session.world.lorebooks || []).flatMap((b) =>
          Object.values(b.entries || {})
            .filter(
              (entry) =>
                !compiledStack.activatedLorebookEntries.some(
                  (act) => act.uid === entry.uid && act.comment === entry.comment
                )
            )
            .map((entry) => ({
              uid: entry.uid,
              comment: entry.comment,
              keys: entry.key,
              reason: entry.disable
                ? "Disabled entry"
                : "Primary/secondary keywords did not match recent chat window",
            }))
        ),
      },
    },
  };
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1:4321");
  if (req.method !== "GET" && req.method !== "HEAD" && !isTrustedLocalOrigin(req.headers.origin, req.headers.host)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, code: "origin_not_allowed" }));
    return;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    const session = sessions.get(activeWorldId) ?? fallbackSession;

    if (url.pathname.startsWith("/api/") && url.pathname !== "/api/logs" && url.pathname !== "/api/logs/client") {
      wfLog("HTTP", "info", `${req.method} ${url.pathname}`);
    }

    if (req.method === "GET" && url.pathname === "/api/logs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ logs: [...systemLogsBuffer].reverse() }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/logs/clear") {
      systemLogsBuffer.length = 0;
      wfLog("SYSTEM", "info", "Cleared system logs buffer");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ logs: [...systemLogsBuffer].reverse() }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/logs/client") {
      const body = await readBody(req);
      wfLog(
        String(body.category || "UI-EVENT"),
        (body.level as "info" | "warn" | "error") || "info",
        String(body.message || "Client UI event"),
        body.details as Record<string, unknown> | undefined
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/npc/extract-from-scene") {
      const sceneText =
        session.chatHistory.at(-1)?.assistant_prose || session.world.first_message || "";
      const extracted = await extractPresentNpcsFromSceneWithLLM(
        session.world,
        session.npcs,
        sceneText
      );
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          extractedCount: extracted.length,
          state: buildClientState(session),
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/world/switch") {
      const body = await readBody(req);
      const targetId = String(body.worldId ?? "");
      if (!sessions.has(targetId)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "World not found" }));
        return;
      }
      activeWorldId = targetId;
      const targetSession = sessions.get(activeWorldId)!;
      if (body.startCampaign === true) {
        targetSession.hasStarted = true;
        targetSession.lastPlayedAt = new Date().toISOString();
      }
      if (body.resetCampaign === true) {
        const fresh = initSession(targetSession.world, Boolean(body.startCampaign ?? false));
        sessions.set(targetId, fresh);
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(sessions.get(activeWorldId)!)));
      return;
    }

    // START A BRAND-NEW ROLEPLAY PLAYTHROUGH (CHAT SESSION) FROM ANY WORLD CARD TEMPLATE
    if (req.method === "POST" && url.pathname === "/api/roleplay/start-new") {
      const body = await readBody(req);
      const sourceId = String(body.worldCardId || body.worldId || activeWorldId);
      const templateCard =
        worldCardsLibrary.get(sourceId) ||
        sessions.get(sourceId)?.world;
      const sourceSession = sessions.get(sourceId);
      if (!templateCard) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Source World Card not found" }));
        return;
      }
      // If an unstarted 0-turn session already exists for this exact ID and overwriteExisting is requested
      if (sourceSession && (!sourceSession.hasStarted || sourceSession.chatHistory.length === 0) && body.forceNewChat !== true) {
        const fresh = initSession(templateCard, true, sourceSession.sessionId, sourceSession.chatTitle);
        if ((templateCard.seed_npcs || []).length === 0 && sourceSession.npcs.length > 0) {
          fresh.npcs = structuredClone(sourceSession.npcs).map((n) => ({
            ...n,
            memories: [],
            unconsolidated_event_ids: [],
            diary_entries: [],
          }));
        }
        await bootstrapWorldCastAndLocationsWithLLM(fresh);
        sessions.set(sourceSession.sessionId, fresh);
        activeWorldId = sourceSession.sessionId;
        saveUserStoreToDisk();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(buildClientState(fresh)));
        return;
      }
      // Create a brand-new independent Chat Session referencing templateCard.id!
      const existingChatsForCard = Array.from(sessions.values()).filter(
        (s) => s.worldCardId === templateCard.id
      ).length;
      const newChatSessionId = `chat_${Date.now()}_${templateCard.id}`;
      const baseName = templateCard.name.replace(/\s*\[(?:Run|Branch).*?\]$/i, "");
      const runLabel = String(body.chatTitle || `${baseName} — Chat #${existingChatsForCard + 1}`);
      const clonedCard = structuredClone(templateCard);
      const newSess = initSession(clonedCard, true, newChatSessionId, runLabel);
      newSess.worldCardId = templateCard.id;
      if (newSess.npcs.length === 0 && sourceSession && sourceSession.npcs.length > 0) {
        newSess.npcs = structuredClone(sourceSession.npcs).map((n) => ({
          ...n,
          memories: [],
          unconsolidated_event_ids: [],
          diary_entries: [],
        }));
      }
      await bootstrapWorldCastAndLocationsWithLLM(newSess);
      sessions.set(newChatSessionId, newSess);
      activeWorldId = newChatSessionId;
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(newSess)));
      return;
    }

    // BRANCH / FORK AN EXISTING ROLEPLAY SESSION AT ANY TURN
    if (req.method === "POST" && url.pathname === "/api/roleplay/branch") {
      const body = await readBody(req);
      const sourceId = String(body.worldId || activeWorldId);
      const sourceSession = sessions.get(sourceId);
      if (!sourceSession) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Source roleplay not found" }));
        return;
      }
      const maxTurn = sourceSession.chatHistory.at(-1)?.turn_id ?? 0;
      const targetTurnId = typeof body.targetTurnId === "number" ? body.targetTurnId : maxTurn;
      const newId = `world_${Date.now()}`;
      const baseName = sourceSession.world.name.replace(/\s*\[(?:Run|Branch).*?\]$/i, "");
      const branchLabel = String(body.branchName || `Branch @ Turn #${targetTurnId}`);

      const branchedWorld = structuredClone(sourceSession.world);
      branchedWorld.id = newId;
      branchedWorld.name = `${baseName} [${branchLabel}]`;

      const branchedSession = initSession(branchedWorld, true);
      branchedSession.chatHistory = structuredClone(
        sourceSession.chatHistory.filter((t) => t.turn_id <= targetTurnId)
      );
      branchedSession.events = structuredClone(
        sourceSession.events.filter((e) => e.turn_id <= targetTurnId)
      );
      branchedSession.npcs = structuredClone(sourceSession.npcs).map((npc) => ({
        ...npc,
        memories: (npc.memories || []).filter((m) => m.created_at_turn_id <= targetTurnId),
        diary_entries: (npc.diary_entries || []).filter((d) => d.created_at_turn_id <= targetTurnId),
      }));
      branchedSession.macroStorySummary = sourceSession.macroStorySummary;
      branchedSession.activeThreadsLedger = structuredClone(sourceSession.activeThreadsLedger);
      branchedSession.authorsNote = sourceSession.authorsNote;
      branchedSession.lastPlayedAt = new Date().toISOString();

      sessions.set(newId, branchedSession);
      activeWorldId = newId;
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(branchedSession)));
      return;
    }

    // DELETE AN ONGOING ROLEPLAY PLAYTHROUGH (Reset campaign or delete branch)
    if (req.method === "POST" && url.pathname === "/api/roleplay/delete") {
      const body = await readBody(req);
      const targetId = String(body.worldId || activeWorldId);
      const targetSession = sessions.get(targetId);
      if (targetSession) {
        const isBranchOrRun = /\[(?:New Run|Branch.*?)\]$/i.test(targetSession.world.name);
        if (isBranchOrRun && sessions.size > 1) {
          // Delete the branched/secondary run completely
          sessions.delete(targetId);
          if (activeWorldId === targetId) {
            activeWorldId = Array.from(sessions.keys())[0] ?? "";
          }
        } else {
          // Reset theOngoing Roleplay session back to unstarted Turn #0 while preserving the World Card in the library!
          targetSession.chatHistory = [];
          targetSession.events = [];
          targetSession.hasStarted = false;
          for (const npc of targetSession.npcs) {
            npc.memories = [];
            npc.unconsolidated_event_ids = [];
            npc.diary_entries = [];
          }
        }
        saveUserStoreToDisk();
      }
      const nextSess = sessions.get(activeWorldId) ?? fallbackSession;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(nextSess)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/world/delete") {
      const body = await readBody(req);
      const targetId = String(body.worldId ?? body.worldCardId ?? "");
      worldCardsLibrary.delete(targetId);
      for (const [sessKey, sessVal] of Array.from(sessions.entries())) {
        if (
          sessKey === targetId ||
          sessVal.sessionId === targetId ||
          sessVal.worldCardId === targetId ||
          sessVal.world.id === targetId
        ) {
          worldCardsLibrary.delete(sessVal.worldCardId);
          worldCardsLibrary.delete(sessVal.world.id);
          sessions.delete(sessKey);
        }
      }
      if (!sessions.has(activeWorldId)) {
        activeWorldId = Array.from(sessions.keys())[0] ?? "";
      }
      saveUserStoreToDisk();
      const nextSess = sessions.get(activeWorldId) ?? fallbackSession;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(nextSess)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/world/create") {
      const body = await readBody(req);
      const id = String(body.id || `world_${Date.now()}`);
      const initialAge = Number(
        body.protagonist_age ??
          (body.custom_variables as Record<string, unknown>)?.protagonist_age ??
          20
      );
      const garmentsInput = Array.isArray(body.garments)
        ? body.garments.map(String).filter(Boolean)
        : [];
      const accessoriesInput = Array.isArray(body.accessories)
        ? body.accessories.map(String).filter(Boolean)
        : [];
      const explicitSeedNpcs: NPCCard[] = Array.isArray(body.seed_npcs)
        ? (body.seed_npcs as NPCCard[])
        : [];

      const isMinor = initialAge < 18;
      const customVars: Record<string, unknown> = {
        protagonist_age: initialAge,
        ...(typeof body.custom_variables === "object" && body.custom_variables !== null
          ? (body.custom_variables as Record<string, unknown>)
          : {}),
      };

      const customVarDefs: WorldCard["variable_definitions"] = Array.isArray(body.variable_definitions)
        ? (body.variable_definitions as WorldCard["variable_definitions"])
        : [
            ...DEFAULT_VARIABLE_DEFINITIONS,
            {
              key: "custom.protagonist_age",
              type: "number",
              rule: "Dynamic age of the protagonist; changes over time as birthdays/years advance.",
            },
          ];

      const attachedBookIds = Array.isArray(body.attached_lorebook_ids)
        ? body.attached_lorebook_ids.map(String)
        : [];
      const attachedBooks = attachedBookIds
        .map((bid) => lorebookLibrary.get(bid))
        .filter((b): b is SillyTavernLorebook & { id: string } => Boolean(b));

      const rawFaceclaim = String(body.protagonist_faceclaim || "").trim();
      const newCard: WorldCard = {
        id,
        name: String(body.name || "Untitled World"),
        version: "1.0.0",
        author: "User",
        description: String(body.description || ""),
        world_rules: String(body.world_rules || ""),
        protagonist: {
          id: "char_protagonist",
          name: String(body.protagonist_name || "Protagonist"),
          pov_anchor: String(body.pov_anchor || body.protagonist_name || "the protagonist"),
          description: String(body.protagonist_description || ""),
          personality: String(body.protagonist_personality || ""),
          age: initialAge,
          gender: String(body.protagonist_gender || ""),
          ethnicity: String(body.protagonist_ethnicity || ""),
          faceclaim: rawFaceclaim ? enforceFaceclaimLock(rawFaceclaim, rawFaceclaim, isMinor) : "",
          height_build: String(body.height_build || ""),
          hair: String(body.hair || ""),
          eyes: String(body.eyes || ""),
          distinguishing_marks: String(body.distinguishing_marks || ""),
          garments: garmentsInput,
          accessories: accessoriesInput,
          unconsolidated_event_ids: [],
          memories: [],
          diary_entries: [],
        },
        tracked_variables: {
          ingame_datetime: String(body.ingame_datetime || "01-01-2025, 12:00"),
          day_of_week: String(body.day_of_week || "Monday"),
          time_mode: "live",
          macro_location: String(body.macro_location || ""),
          micro_location: String(body.micro_location || ""),
          weather: String(body.weather || ""),
          vitals: {
            hunger: "Full",
            energy: "Rested",
            hygiene: "Fresh",
            bladder_bowel: "Fine",
            arousal: "Unaroused",
            health: "Healthy",
          },
          custom: customVars,
        },
        variable_definitions: customVarDefs,
        seed_npcs: explicitSeedNpcs,
        lorebooks: attachedBooks,
        first_message: String(body.first_message || ""),
      };

      const createdSession = initSession(newCard, Boolean(body.startImmediately ?? false));
      worldCardsLibrary.set(id, structuredClone(createdSession.world));
      sessions.set(id, createdSession);
      activeWorldId = id;

      // Give the LLM full power to extract/generate Present NPCs, 4 Off-Screen Locations, Off-Screen NPCs, and Initial Beats from the Roleplay!
      await bootstrapWorldCastAndLocationsWithLLM(createdSession);
      worldCardsLibrary.set(id, structuredClone(createdSession.world));
      saveUserStoreToDisk();

      // If live image rendering is enabled, render the Opening Scene (Scene #0) asynchronously in the background with ALL present NPCs!
      if (providerSettings.imageProviderType !== "svg_preview" && createdSession.world.first_message) {
        (async () => {
          try {
            const initPrompt = await compileOneToOneSceneImagePrompt({
              session: createdSession,
              targetTurn: null,
            });
            const svgFallback = generateSvgSceneDataUrl({
              worldName: createdSession.world.name,
              location: createdSession.world.tracked_variables.micro_location,
              datetime: createdSession.world.tracked_variables.ingame_datetime,
              weather: createdSession.world.tracked_variables.weather,
              characters: [
                {
                  name: createdSession.world.protagonist.name,
                  faceclaim: createdSession.world.protagonist.faceclaim,
                  isProtagonist: true,
                },
              ],
            });
            const renderedUrl = await generateLiveSceneImageOnTheFly(initPrompt, svgFallback);
            if (renderedUrl && renderedUrl !== svgFallback) {
              (createdSession.world as WorldCard & { customInitialBanner?: string }).customInitialBanner = renderedUrl;
              const libCard = worldCardsLibrary.get(id);
              if (libCard) {
                (libCard as WorldCard & { customInitialBanner?: string }).customInitialBanner = renderedUrl;
              }
              saveUserStoreToDisk();
              wfLog("IMAGE-INIT", "info", `Rendered Opening Scene #0 image for "${createdSession.world.name}" → ${renderedUrl}`);
            }
          } catch (err) {
            wfLog("IMAGE-INIT", "warn", `Opening scene image render failed: ${(err as Error).message}`);
          }
        })();
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(sessions.get(activeWorldId)!)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/world/update") {
      const body = await readBody(req);
      const targetCardId = String(body.worldCardId || session.worldCardId || session.world.id);
      let blueprintCard = worldCardsLibrary.get(targetCardId);
      if (!blueprintCard && worldCardsLibrary.size > 0) {
        blueprintCard = Array.from(worldCardsLibrary.values()).find(
          (c) => c.id === targetCardId || c.name === session.world.name
        );
      }
      if (!blueprintCard && sessions.has(activeWorldId)) {
        blueprintCard = structuredClone(session.world);
        blueprintCard.id = targetCardId;
        worldCardsLibrary.set(targetCardId, blueprintCard);
      }

      if (typeof body.name === "string" && body.name.trim()) {
        session.world.name = body.name.trim();
        if (blueprintCard) blueprintCard.name = body.name.trim();
      }
      if (typeof body.description === "string") {
        session.world.description = body.description;
        if (blueprintCard) blueprintCard.description = body.description;
      }
      if (typeof body.world_rules === "string") {
        session.world.world_rules = body.world_rules;
        if (blueprintCard) blueprintCard.world_rules = body.world_rules;
      }
      if (typeof body.first_message === "string") {
        session.world.first_message = body.first_message;
        if (blueprintCard) blueprintCard.first_message = body.first_message;
      }
      if (typeof body.weather === "string") {
        session.world.tracked_variables.weather = body.weather;
        if (blueprintCard) blueprintCard.tracked_variables.weather = body.weather;
      }
      if (typeof body.ingame_datetime === "string") {
        session.world.tracked_variables.ingame_datetime = body.ingame_datetime;
        if (blueprintCard) blueprintCard.tracked_variables.ingame_datetime = body.ingame_datetime;
      }
      if (typeof body.day_of_week === "string") {
        session.world.tracked_variables.day_of_week = body.day_of_week;
        if (blueprintCard) blueprintCard.tracked_variables.day_of_week = body.day_of_week;
      }

      if (body.protagonist && typeof body.protagonist === "object") {
        const p = body.protagonist as Record<string, unknown>;
        const age = Number(p.age ?? session.world.protagonist.age);
        session.world.protagonist = {
          ...session.world.protagonist,
          name: String(p.name ?? session.world.protagonist.name),
          pov_anchor: String(p.pov_anchor ?? session.world.protagonist.pov_anchor),
          description:
            typeof p.description === "string"
              ? p.description
              : session.world.protagonist.description || "",
          personality:
            typeof p.personality === "string"
              ? p.personality
              : session.world.protagonist.personality || "",
          age,
          gender: String(p.gender ?? session.world.protagonist.gender),
          ethnicity: String(p.ethnicity ?? session.world.protagonist.ethnicity),
          faceclaim: enforceFaceclaimLock(
            String(p.faceclaim ?? session.world.protagonist.faceclaim),
            session.world.protagonist.faceclaim,
            age < 18
          ),
          height_build: String(p.height_build ?? session.world.protagonist.height_build),
          hair: String(p.hair ?? session.world.protagonist.hair),
          eyes: String(p.eyes ?? session.world.protagonist.eyes),
          distinguishing_marks: String(
            p.distinguishing_marks ?? session.world.protagonist.distinguishing_marks
          ),
          garments: Array.isArray(p.garments)
            ? enforceGarmentListSpecificity(p.garments.map(String), session.world.protagonist.garments)
            : session.world.protagonist.garments,
          accessories: Array.isArray(p.accessories)
            ? enforceGarmentListSpecificity(
                p.accessories.map(String),
                session.world.protagonist.accessories
              )
            : session.world.protagonist.accessories,
        };
        if (blueprintCard) {
          blueprintCard.protagonist = {
            ...blueprintCard.protagonist,
            name: session.world.protagonist.name,
            pov_anchor: session.world.protagonist.pov_anchor,
            description: session.world.protagonist.description,
            personality: session.world.protagonist.personality,
            gender: session.world.protagonist.gender,
            ethnicity: session.world.protagonist.ethnicity,
            faceclaim: session.world.protagonist.faceclaim,
            height_build: session.world.protagonist.height_build,
            hair: session.world.protagonist.hair,
            eyes: session.world.protagonist.eyes,
            distinguishing_marks: session.world.protagonist.distinguishing_marks,
          };
        }
      }

      if (Array.isArray(body.variable_definitions)) {
        session.world.variable_definitions = body.variable_definitions as WorldCard["variable_definitions"];
        if (blueprintCard) blueprintCard.variable_definitions = structuredClone(session.world.variable_definitions);
      }

      if (Array.isArray(body.attached_lorebook_ids)) {
        session.world.lorebooks = body.attached_lorebook_ids
          .map((bid) => lorebookLibrary.get(String(bid)))
          .filter((b): b is SillyTavernLorebook & { id: string } => Boolean(b));
        if (blueprintCard) blueprintCard.lorebooks = structuredClone(session.world.lorebooks);
      }

      if (body.vitals && typeof body.vitals === "object") {
        session.world.tracked_variables.vitals = sanitizeVitalsLadders(
          body.vitals as Partial<typeof session.world.tracked_variables.vitals>,
          session.world.tracked_variables.vitals
        );
      }
      if (typeof body.micro_location === "string") {
        session.world.tracked_variables.micro_location = body.micro_location;
        if (blueprintCard) blueprintCard.tracked_variables.micro_location = body.micro_location;
      }
      if (typeof body.macro_location === "string") {
        session.world.tracked_variables.macro_location = body.macro_location;
        if (blueprintCard) blueprintCard.tracked_variables.macro_location = body.macro_location;
      }
      if (typeof body.authorsNote === "string") {
        session.authorsNote = body.authorsNote;
      }
      if (typeof body.authorsNoteDepth === "number") {
        session.authorsNoteDepth = body.authorsNoteDepth;
      }
      if (body.custom && typeof body.custom === "object") {
        session.world.tracked_variables.custom = {
          ...(body.replaceCustom ? {} : session.world.tracked_variables.custom),
          ...(body.custom as Record<string, unknown>),
        };
        if (typeof session.world.tracked_variables.custom.protagonist_age === "number") {
          session.world.protagonist.age = Number(session.world.tracked_variables.custom.protagonist_age);
        }
        if (blueprintCard) {
          blueprintCard.tracked_variables.custom = structuredClone(session.world.tracked_variables.custom);
        }
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/turn") {
      const body = await readBody(req);
      const userInput = String(body.userInput ?? "").trim();
      if (!userInput) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "userInput is required" }));
        return;
      }
      const result = await runSimulationTurn({ session, userInput });
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result, state: buildClientState(session) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/time/advance") {
      const body = await readBody(req);
      const minutes = Number(body.minutes ?? 60);
      const label = String(body.label ?? `+${minutes} min`);
      const activityHint = String(
        body.activityHint ?? `Waiting / observing ${session.world.tracked_variables.micro_location}`
      );
      const result = await runSimulationTurn({
        session,
        userInput: activityHint,
        isTimeAdvanceButton: true,
        forcedMinutes: minutes,
        timeAdvanceLabel: label,
      });
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ result, state: buildClientState(session) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/turn/rollback") {
      const body = await readBody(req);
      const targetTurnId = Number(body.targetTurnId ?? 0);
      const rolled = session.snapshotStore.rollbackToTurn({
        targetTurnId,
        branchId: session.branchId,
        world: session.world,
        allEvents: session.events,
        chatHistory: session.chatHistory,
      });
      session.world = rolled.restoredWorld;
      session.npcs = rolled.restoredNpcs;
      session.events = rolled.restoredEvents;
      session.chatHistory = rolled.restoredChatHistory;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/npc/voice") {
      const body = await readBody(req);
      const npcId = String(body.npcId ?? "");
      const npc = session.npcs.find((n) => n.id === npcId);
      if (!npc) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "NPC not found" }));
        return;
      }
      const voicePatch = (body.voiceConfig ?? {}) as Partial<NPCVoiceConfig>;
      npc.voice_config = {
        ...resolveNpcVoiceConfig(npc),
        ...voicePatch,
        pitch: Number(voicePatch.pitch ?? npc.voice_config?.pitch ?? 1.0),
        speed: Number(voicePatch.speed ?? npc.voice_config?.speed ?? 1.0),
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ npc, state: buildClientState(session) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/npc/create") {
      const body = await readBody(req);
      const isMinor = Number(body.age ?? 25) < 18;
      const newNpc: NPCCard = {
        id: `npc_${String(body.name || "custom")
          .toLowerCase()
          .replace(/\s+/g, "_")}_${Date.now().toString().slice(-3)}`,
        name: String(body.name || "New NPC"),
        age: Number(body.age ?? 25),
        gender: String(body.gender || "female"),
        ethnicity: String(body.ethnicity || "white European"),
        faceclaim: enforceFaceclaimLock(String(body.faceclaim || "Eva Green"), "Eva Green", isMinor),
        is_minor: isMinor,
        physical: {
          height_build: String(body.height_build || "average height, slender"),
          hair: String(body.hair || "dark wavy hair"),
          eyes: String(body.eyes || "green eyes"),
          facial_features: "distinctive features",
          distinguishing_marks: "none",
        },
        visual_state: {
          garments: enforceGarmentListSpecificity(
            Array.isArray(body.garments) ? body.garments.map(String) : undefined,
            ["emerald-green wool sweater (size S, fitted, unbranded, solid)", "black denim jeans (size S, slim fit)"]
          ),
          accessories: enforceGarmentListSpecificity(
            Array.isArray(body.accessories) ? body.accessories.map(String) : undefined,
            ["silver pendant necklace"]
          ),
          current_position: `near ${session.world.protagonist.pov_anchor}`,
        },
        psychology: {
          bio: String(body.bio || "A distinct individual in this world."),
          personality: String(body.personality || "Sharp-witted, independent, observant"),
          voice_and_tics: String(body.voice_and_tics || "Calm contralto voice"),
          likes: ["honesty"],
          dislikes: ["deceit"],
          fears: ["failure"],
          private_agenda: String(body.private_agenda || "Pursue their personal goal in the city."),
          agenda_progress_steps: [],
        },
        location_state: {
          current_location: session.world.tracked_variables.micro_location,
          is_present: Boolean(body.is_present ?? true),
          current_activity: "In scene",
        },
        unconsolidated_event_ids: [],
        memories: [],
        diary_entries: [],
      };
      newNpc.voice_config = resolveNpcVoiceConfig(newNpc);
      session.npcs.push(newNpc);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lorebook/create") {
      const body = await readBody(req);
      const id = `lb_${Date.now()}`;
      const newBook = {
        ...importSillyTavernLorebook(
          {
            name: String(body.name || "New Lorebook"),
            description: String(body.description || ""),
            scanDepth: Number(body.scanDepth ?? 4),
            tokenBudget: Number(body.tokenBudget ?? 1024),
            recursiveScanning: Boolean(body.recursiveScanning ?? true),
            entries: {},
          },
          String(body.name || "New Lorebook")
        ),
        id,
      };
      lorebookLibrary.set(id, newBook);
      activeLorebookId = id;
      if (sessions.has(activeWorldId)) {
        session.world.lorebooks = [...(session.world.lorebooks ?? []), newBook];
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ created: newBook, state: buildClientState(session) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lorebook/select") {
      const body = await readBody(req);
      const targetId = String(body.lorebookId ?? "");
      if (lorebookLibrary.has(targetId)) {
        activeLorebookId = targetId;
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lorebook/rename") {
      const body = await readBody(req);
      const targetId = String(body.lorebookId || activeLorebookId);
      const newName = String(body.name || "").trim();
      const book = lorebookLibrary.get(targetId);
      if (!book || !newName) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Lorebook not found or empty name" }));
        return;
      }
      book.name = newName;
      if (typeof body.description === "string") book.description = body.description;
      for (const s of sessions.values()) {
        for (const lb of s.world.lorebooks || []) {
          if ((lb as { id?: string }).id === targetId) lb.name = newName;
        }
      }
      for (const wc of worldCardsLibrary.values()) {
        for (const lb of wc.lorebooks || []) {
          if ((lb as { id?: string }).id === targetId) lb.name = newName;
        }
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    // SIMULATE OR ADD AN OFF-SCREEN LOCATION BEAT ON DEMAND (POST /api/offscreen/simulate)
    if (req.method === "POST" && url.pathname === "/api/offscreen/simulate") {
      const body = await readBody(req);
      const targetLocation = String(body.location || "").trim();
      const customActorName = String(body.npcName || "").trim();
      const customActorFaceclaim = String(body.faceclaim || "Ralph Fiennes").trim();
      const customAgenda = String(body.agenda || "").trim();

      if (customActorName && targetLocation) {
        const exists = session.npcs.some((n) => n.name.toLowerCase() === customActorName.toLowerCase());
        if (!exists) {
          const spawned: NPCCard = {
            id: `npc_${customActorName.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
            name: customActorName,
            age: Number(body.age || 36),
            gender: String(body.gender || "male"),
            ethnicity: "white European",
            faceclaim: customActorFaceclaim,
            is_minor: false,
            physical: {
              height_build: "tall, lean and commanding build",
              hair: "neatly swept dark-brown hair with silver at the temples",
              eyes: "sharp slate-grey eyes",
              facial_features: "high cheekbones, aquiline nose, stern jawline",
              distinguishing_marks: "signet ring scar on right ring finger",
            },
            visual_state: {
              garments: [
                "tailored charcoal-black wool frock coat (size L, structured fit, fine worsted wool)",
                "high-collared crisp white linen shirt with silver cravat pin (size L, fitted)",
                "black tailored wool trousers (size L, straight fit)",
              ],
              accessories: ["carved dark-wood cane with silver handle"],
              current_position: `at ${targetLocation}`,
            },
            psychology: {
              bio: `Autonomous world figure operating at ${targetLocation}.`,
              personality: "Calculating, observant, self-directed",
              voice_and_tics: "Measured, resonant baritone",
              likes: [],
              dislikes: [],
              fears: [],
              private_agenda: customAgenda || `Advance their operations at ${targetLocation}.`,
              agenda_progress_steps: [],
            },
            location_state: {
              current_location: targetLocation,
              is_present: false,
              current_activity: customAgenda || `Operating at ${targetLocation}`,
            },
            unconsolidated_event_ids: [],
            memories: [],
            diary_entries: [],
            core_memory_summary: [],
          };
          spawned.voice_config = resolveNpcVoiceConfig(spawned);
          session.npcs.push(spawned);
        }
      }

      const locNpcs = session.npcs.filter(
        (n) =>
          !n.location_state.is_present &&
          (!targetLocation || n.location_state.current_location.toLowerCase() === targetLocation.toLowerCase())
      );
      const actors = locNpcs.length > 0 ? locNpcs : session.npcs.filter((n) => !n.location_state.is_present).slice(0, 1);
      const activeLoc = targetLocation || actors[0]?.location_state.current_location || `${session.world.tracked_variables.macro_location} — Off-Screen Sector`;
      const lead = actors[0];
      const lastLocEv = [...session.events]
        .reverse()
        .find((e) => e.scope === "offscreen" && e.location === activeLoc);

      let beatContent = `At ${activeLoc}, ${lead ? lead.name : "autonomous factions"} moved deliberately through the dimly lit space while advancing their agenda (${lead?.psychology.private_agenda || "consolidating local influence"}). "${
        lead ? `We cannot afford any delays tonight—every detail at ${activeLoc} must be locked down before dawn,` : `Keep the perimeter secure until the signal arrives,`
      }" ${lead ? lead.name : "the operative"} murmured, sealing a fresh dispatch. [🌊 World Ripple: Preparations at ${activeLoc} accelerate behind the scenes.]`;

      if (providerSettings.useLiveLLM && providerSettings.utilityAgent.apiKey && lead) {
        try {
          const raw = await callLLM({
            config: providerSettings.utilityAgent,
            jsonMode: true,
            messages: [
              {
                role: "system",
                content: `You are the Off-Screen Location Scene Simulator Agent. Write a vivid 3-4 sentence off-screen mini-scene (70-110 words) taking place at "${activeLoc}" featuring ${actors.map((a) => a.name).join(", ")}. MUST include: (1) concrete physical action & sensory detail, (2) at least one line of spoken dialogue or muttered monologue in quotes "..." in their authentic voice/dialect, and (3) a tangible world ripple. CRITICAL: Zero omniscience of unseen protagonist scenes! Return JSON: { "event_summary": string, "ripple_effect": string }`,
              },
              {
                role: "user",
                content: JSON.stringify({
                  location: activeLoc,
                  ingame_datetime: session.world.tracked_variables.ingame_datetime,
                  previous_event: lastLocEv?.content || null,
                  actors: actors.map((a) => ({
                    name: a.name,
                    bio: a.psychology.bio,
                    voice_and_tics: a.psychology.voice_and_tics,
                    private_agenda: a.psychology.private_agenda,
                  })),
                }),
              },
            ],
          });
          const parsed = JSON.parse(raw || "{}");
          if (parsed.event_summary) {
            beatContent =
              String(parsed.event_summary).trim() +
              (parsed.ripple_effect ? ` [🌊 World Ripple: ${String(parsed.ripple_effect).trim()}]` : "");
          }
        } catch (err) {
          console.error("Off-screen simulate error:", err);
        }
      }

      const nextEvId = (session.events.at(-1)?.id ?? 200) + 1;
      const newEv: WorldEvent = {
        id: nextEvId,
        turn_id: session.chatHistory.length,
        branch_id: session.branchId,
        scope: "offscreen",
        previous_event_id: lastLocEv?.id,
        event_type: "offscreen_location_simulation",
        content: beatContent,
        present_npcs: actors.map((a) => a.id),
        location: activeLoc,
        ingame_date: session.world.tracked_variables.ingame_datetime,
      };
      session.events.push(newEv);
      for (const a of actors) {
        a.location_state.current_activity = beatContent;
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ event: newEv, state: buildClientState(session) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lorebook/delete") {
      const body = await readBody(req);
      const targetId = String(body.lorebookId ?? activeLorebookId);
      lorebookLibrary.delete(targetId);
      if (activeLorebookId === targetId) {
        activeLorebookId = Array.from(lorebookLibrary.keys())[0] ?? "";
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lorebook/import") {
      const body = await readBody(req);
      const rawBook = (body.lorebook ?? body) as Record<string, unknown>;
      const id = `lb_${Date.now()}`;
      const imported = {
        ...importSillyTavernLorebook(
          rawBook,
          String(rawBook.name || body.name || "Imported SillyTavern Book")
        ),
        id,
      };
      lorebookLibrary.set(id, imported);
      activeLorebookId = id;
      if (sessions.has(activeWorldId)) {
        session.world.lorebooks = [...(session.world.lorebooks ?? []), imported];
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ imported, state: buildClientState(session) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lorebook/entry") {
      const body = await readBody(req);
      const targetBookId = String(body.lorebookId || activeLorebookId);
      let book = lorebookLibrary.get(targetBookId);
      if (!book) {
        const id = `lb_${Date.now()}`;
        book = {
          ...importSillyTavernLorebook({ name: String(body.bookName || "Custom Lorebook"), entries: {} }),
          id,
        };
        lorebookLibrary.set(id, book);
        activeLorebookId = id;
        if (sessions.has(activeWorldId)) {
          session.world.lorebooks = [...(session.world.lorebooks ?? []), book];
        }
      }
      const uid =
        typeof body.uid === "number"
          ? body.uid
          : Math.max(0, ...Object.values(book.entries).map((e) => e.uid)) + 1;

      const entry: SillyTavernLorebookEntry = {
        uid,
        key: Array.isArray(body.key)
          ? body.key.map(String)
          : String(body.key ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
        keysecondary: Array.isArray(body.keysecondary)
          ? body.keysecondary.map(String)
          : String(body.keysecondary ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
        comment: String(body.comment || `Entry #${uid}`),
        content: String(body.content || ""),
        constant: Boolean(body.constant ?? false),
        selective: true,
        selectiveLogic: (Number(body.selectiveLogic ?? 0) as 0 | 1 | 2 | 3),
        order: Number(body.order ?? 100),
        position: Number(body.position ?? 1),
        disable: Boolean(body.disable ?? false),
        excludeRecursion: Boolean(body.excludeRecursion ?? false),
        preventRecursion: Boolean(body.preventRecursion ?? false),
        delayUntilRecursion: false,
        probability: 100,
        useProbability: false,
        depth: Number(body.depth ?? 4),
        group: String(body.group ?? ""),
        groupWeight: 100,
        scanDepth: null,
        caseSensitive: false,
        matchWholeWords: true,
        automationId: "",
        role: 0,
        sticky: Number(body.sticky ?? 0),
        cooldown: 0,
        delay: 0,
        vectorized: false,
        addMemo: true,
        displayIndex: uid,
        extensions: {},
      };
      book.entries[String(uid)] = entry;
      // Sync attached lorebook copy in active session
      if (session.world.lorebooks) {
        const idx = session.world.lorebooks.findIndex(
          (b) => (b as { id?: string }).id === book!.id || b.name === book!.name
        );
        if (idx >= 0) session.world.lorebooks[idx] = book;
        else session.world.lorebooks.push(book);
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ entry, state: buildClientState(session) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lorebook/entry/delete") {
      const body = await readBody(req);
      const book = lorebookLibrary.get(String(body.lorebookId || activeLorebookId));
      if (book && body.uid !== undefined) {
        delete book.entries[String(body.uid)];
        if (session.world.lorebooks) {
          const idx = session.world.lorebooks.findIndex(
            (b) => (b as { id?: string }).id === book.id || b.name === book.name
          );
          if (idx >= 0) session.world.lorebooks[idx] = book;
        }
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/lorebook/export/")) {
      const target = url.pathname.split("/").pop() ?? "";
      const book =
        lorebookLibrary.get(target) ??
        lorebookLibrary.get(activeLorebookId) ??
        Array.from(lorebookLibrary.values())[Number(target) || 0] ??
        session.world.lorebooks?.[Number(target) || 0];
      if (!book) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "No lorebook found" }));
        return;
      }
      const safeFilename = (book.name || "lorebook")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "");
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${safeFilename || "lorebook"}.json"`,
      });
      res.end(exportSillyTavernLorebook(book));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/prompts/update") {
      const body = await readBody(req);
      editablePrompts = {
        ...editablePrompts,
        ...(body as Partial<typeof editablePrompts>),
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/providers/test") {
      const body = await readBody(req);
      const provider = String(body.provider || providerSettings.chatAgent.provider).toLowerCase();
      if (process.env.WF_OFFLINE_TEST === "1" && !["comfyui", "piper"].includes(provider)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "offline_test_mode", provider }));
        return;
      }
      const suppliedKey = body.apiKey;

      if (provider === "openrouter" || provider === "nanogpt") {
        const apiKey = resolveConnectionTestKey(provider, suppliedKey, providerSettings);
        if (!apiKey) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "missing_key", provider }));
          return;
        }
        const model = String(body.model || providerSettings.chatAgent.model).trim();
        if (!model) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "missing_model", provider }));
          return;
        }
        const now = Date.now();
        const lastTestAt = lastLlmProviderTestAt.get(provider) ?? 0;
        const retryAfterMs = cooldownRemainingMs(lastTestAt, now, LLM_PROVIDER_TEST_COOLDOWN_MS);
        if (retryAfterMs > 0) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "cooldown", provider, retryAfterMs }));
          return;
        }
        lastLlmProviderTestAt.set(provider, now);
        const startedAt = now;
        try {
          const response = await callLLM({
            config: {
              provider,
              apiKey,
              model,
              temperature: 0,
              maxTokens: 8,
              enablePromptCaching: false,
            },
            messages: [{ role: "user", content: "Reply with exactly PONG for this connectivity test." }],
            label: "Provider connection test",
            allowSmallMaxTokens: true,
            timeoutMs: 20_000,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: Boolean(response.trim()),
            code: response.trim() ? "connected" : "empty_response",
            provider,
            model,
            elapsedMs: Date.now() - startedAt,
          }));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const upstreamStatus = message.match(/HTTP (\d{3})/)?.[1] ?? null;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: false,
            code: upstreamStatus ? "provider_error" : "network_error",
            provider,
            model,
            status: upstreamStatus,
          }));
        }
        return;
      }

      if (provider === "graydient") {
        const apiKey = resolveConnectionTestKey(provider, suppliedKey, providerSettings);
        if (!apiKey) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "missing_key", provider }));
          return;
        }
        const result = await fetchGraydientWorkflows(apiKey);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: result.source === "live_api",
          code: result.source === "live_api" ? "connected" : "provider_error",
          provider,
          workflowCount: result.source === "live_api" ? result.workflows.length : 0,
          source: result.source,
        }));
        return;
      }

      if (provider === "comfyui") {
        let endpoint;
        try {
          endpoint = new URL(String(body.endpoint || providerSettings.comfyBaseUrl));
        } catch {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "invalid_endpoint", provider }));
          return;
        }
        const host = endpoint.hostname.toLowerCase();
        if (!(["localhost", "127.0.0.1", "[::1]"].includes(host)) || !["http:", "https:"].includes(endpoint.protocol)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "local_endpoint_only", provider }));
          return;
        }
        try {
          const response = await fetch(new URL("/system_stats", endpoint), {
            signal: AbortSignal.timeout(4000),
            redirect: "manual",
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: response.ok,
            code: response.ok ? "connected" : "provider_error",
            provider,
            status: response.status,
          }));
        } catch {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "network_error", provider }));
        }
        return;
      }

      if (provider === "piper") {
        const executable = path.join(__dirname, "piper", "piper.exe");
        const voiceModel = path.join(__dirname, "piper", "voices", "en_US-lessac-medium.onnx");
        const available = fs.existsSync(executable) && fs.existsSync(voiceModel);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: available,
          code: available ? "connected" : "service_missing",
          provider,
        }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, code: "unsupported_test", provider }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/providers/update") {
      const body = await readBody(req);
      const clearOpenRouterKey = body.clearOpenRouterKey === true;
      const clearNanoGptKey = body.clearNanoGptKey === true;
      const clearGraydientKey = body.clearGraydientKey === true;
      const clearFalKey = body.clearFalKey === true;
      if (clearOpenRouterKey) providerSettings.openRouterApiKey = "";
      if (clearNanoGptKey) providerSettings.nanoGptApiKey = "";
      if (clearGraydientKey) providerSettings.graydientApiKey = "";
      if (clearFalKey) providerSettings.falApiKey = "";
      if (clearGraydientKey && providerSettings.imageProviderType === "graydient") providerSettings.imageProviderType = "svg_preview";
      if (clearFalKey && providerSettings.imageProviderType === "fal") providerSettings.imageProviderType = "svg_preview";
      if (typeof body.useLiveLLM === "boolean") providerSettings.useLiveLLM = body.useLiveLLM;
      if (typeof body.imageProviderType === "string") {
        providerSettings.imageProviderType = body.imageProviderType as typeof providerSettings.imageProviderType;
      }
      if ((clearOpenRouterKey && providerSettings.chatAgent.provider === "openrouter") || (clearNanoGptKey && providerSettings.chatAgent.provider === "nanogpt")) {
        providerSettings.chatAgent.apiKey = "";
        providerSettings.useLiveLLM = false;
      }
      if (
        typeof body.graydientApiKey === "string" &&
        body.graydientApiKey.trim() &&
        body.graydientApiKey.trim() !== "•••SET•••"
      ) {
        providerSettings.graydientApiKey = body.graydientApiKey.trim();
        if (providerSettings.imageProviderType === "svg_preview") {
          providerSettings.imageProviderType = "graydient";
        }
      }
      if (typeof body.graydientWorkflow === "string" && body.graydientWorkflow.trim()) {
        providerSettings.graydientWorkflow = body.graydientWorkflow.trim();
      }
      if (
        typeof body.falApiKey === "string" &&
        body.falApiKey.trim() &&
        body.falApiKey.trim() !== "•••SET•••"
      ) {
        providerSettings.falApiKey = body.falApiKey.trim();
      }
      if (typeof body.falEndpoint === "string" && body.falEndpoint.trim()) {
        providerSettings.falEndpoint = body.falEndpoint.trim();
      }
      if (typeof body.comfyBaseUrl === "string" && body.comfyBaseUrl.trim()) {
        providerSettings.comfyBaseUrl = body.comfyBaseUrl.trim();
      }
      if (body.chatAgent && typeof body.chatAgent === "object") {
        const ca = body.chatAgent as Record<string, unknown>;
        const nextProv = (ca.provider as "openrouter" | "nanogpt") ?? providerSettings.chatAgent.provider;
        const incomingKey =
          typeof ca.apiKey === "string" && ca.apiKey.trim() && ca.apiKey !== "•••SET•••"
            ? ca.apiKey.trim()
            : "";
        if (incomingKey) {
          if (nextProv === "nanogpt") {
            providerSettings.nanoGptApiKey = incomingKey;
          } else {
            providerSettings.openRouterApiKey = incomingKey;
          }
        }
        providerSettings.chatAgent = {
          ...providerSettings.chatAgent,
          provider: nextProv,
          model: String(ca.model ?? providerSettings.chatAgent.model),
          apiKey: incomingKey || (nextProv === "nanogpt" ? providerSettings.nanoGptApiKey : providerSettings.openRouterApiKey),
        };
      }
      syncActiveLlmCredentials();
      wfLog(
        "PROVIDER-CONFIG",
        "info",
        `Updated LLM & Image Provider settings → LLM: ${providerSettings.chatAgent.provider.toUpperCase()} (${providerSettings.chatAgent.model}) · Image: ${providerSettings.imageProviderType.toUpperCase()}`
      );
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/scene/regenerate-image") {
      const body = await readBody(req);
      if (providerSettings.imageProviderType === "svg_preview") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            rendered: false,
            reason:
              "No txt2img provider selected yet! Open '🔌 API & Voices' in the top navbar, choose Graydient AI, fal.ai, or Local ComfyUI, and enter your API key / workflow.",
            state: buildClientState(session),
          })
        );
        return;
      }
      if (providerSettings.imageProviderType === "graydient" && !providerSettings.graydientApiKey) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            rendered: false,
            reason:
              "Graydient AI is selected, but no Graydient API Key is set! Open '🔌 API & Voices' to enter your Graydient API key.",
            state: buildClientState(session),
          })
        );
        return;
      }
      if (providerSettings.imageProviderType === "fal" && !providerSettings.falApiKey) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            rendered: false,
            reason:
              "fal.ai is selected, but no fal.ai API Key is set! Open '🔌 API & Voices' to enter your fal.ai API key.",
            state: buildClientState(session),
          })
        );
        return;
      }

      const targetTurnIdx =
        typeof body.turnIndex === "number"
          ? body.turnIndex
          : session.chatHistory.length - 1;
      const targetTurn = targetTurnIdx >= 0 ? session.chatHistory[targetTurnIdx] : null;
      const promptToRender = await compileOneToOneSceneImagePrompt({
        session,
        targetTurn,
      });

      const fallbackSvg = generateSvgSceneDataUrl({
        worldName: session.world.name,
        location: session.world.tracked_variables.micro_location,
        datetime: session.world.tracked_variables.ingame_datetime,
        weather: session.world.tracked_variables.weather,
        characters: [],
      });
      const newImageUrl = await generateLiveSceneImageOnTheFly(promptToRender, fallbackSvg);
      const actuallyRendered = newImageUrl !== fallbackSvg;
      if (actuallyRendered) {
        if (targetTurn) {
          targetTurn.image_url = newImageUrl;
          targetTurn.txt2img_prompt = promptToRender;
        } else {
          (session as { customInitialBanner?: string }).customInitialBanner = newImageUrl;
        }
        saveUserStoreToDisk();
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          rendered: actuallyRendered,
          reason: actuallyRendered
            ? `Rendered via ${providerSettings.imageProviderType}`
            : `Failed to render via ${providerSettings.imageProviderType}${lastImageProviderError ? ` (${lastImageProviderError})` : ""} — check your API key or workflow in 🔌 API & Voices.`,
          imageUrl: newImageUrl,
          txt2imgPrompt: promptToRender,
          state: buildClientState(session),
        })
      );
      return;
    }

    // REAL LOCAL PIPER NEURAL TTS ENDPOINT (POST /api/tts/speak)
    if (req.method === "POST" && url.pathname === "/api/tts/speak") {
      const body = await readBody(req);
      const rawText = String(body.text ?? "").trim();
      if (!rawText) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "text is required" }));
        return;
      }
      const voiceId = String(body.voiceId || "piper_en_US-lessac-high");
      const speed = Number(body.speed || 1.0);
      const lengthScale = Math.max(0.5, Math.min(2.0, Number((1.0 / speed).toFixed(2))));

      const voicesDir = path.join(__dirname, "piper", "voices");
      let modelFile = "en_US-lessac-medium.onnx";
      if (/northern_english_male|marcus|ryan|guy|david|male/i.test(voiceId)) {
        modelFile = "en_GB-northern_english_male-medium.onnx";
      } else if (/alba|sonia|british|en_gb/i.test(voiceId)) {
        modelFile = "en_GB-alba-medium.onnx";
      }
      const modelPath = path.join(voicesDir, modelFile);
      const piperExe = path.join(__dirname, "piper", "piper.exe");

      if (!fs.existsSync(piperExe) || !fs.existsSync(modelPath)) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Local Piper TTS binary or voice model not found" }));
        return;
      }

      const genDir = path.join(__dirname, "public", "generated");
      if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
      const wavFile = `tts_${Date.now()}.wav`;
      const wavPath = path.join(genDir, wavFile);

      // Clean markdown / excess newlines for smooth Piper synthesis
      const cleanSpeechText = rawText
        .replace(/[*_~`#]+/g, "")
        .replace(/\r?\n+/g, " ")
        .trim();

      await new Promise<void>((resolve, reject) => {
        const proc = spawn(
          piperExe,
          ["-m", modelPath, "-f", wavPath, "--length_scale", String(lengthScale)],
          { cwd: path.join(__dirname, "piper"), stdio: ["pipe", "ignore", "pipe"] }
        );
        let stderr = "";
        proc.stderr.on("data", (d) => (stderr += d.toString()));
        proc.on("error", reject);
        proc.on("close", (code) => {
          if (code === 0 && fs.existsSync(wavPath)) resolve();
          else reject(new Error(`Piper exited with code ${code}: ${stderr}`));
        });
        proc.stdin.write(cleanSpeechText + "\n");
        proc.stdin.end();
      });

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          audioUrl: `/generated/${wavFile}`,
          voiceModel: modelFile.replace(/\.onnx$/, ""),
        })
      );
      return;
    }

    // EDIT OR DELETE EVENTS (POST /api/event/update & POST /api/event/delete)
    if (req.method === "POST" && url.pathname === "/api/event/update") {
      const body = await readBody(req);
      const eventId = Number(body.id);
      const ev = session.events.find((e) => e.id === eventId);
      if (!ev) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Event not found" }));
        return;
      }
      if (typeof body.content === "string") ev.content = body.content.trim();
      if (body.scope === "onscreen" || body.scope === "offscreen") ev.scope = body.scope;
      if (typeof body.ingame_date === "string" && body.ingame_date.trim()) {
        ev.ingame_date = body.ingame_date.trim();
      }
      if (typeof body.location === "string") ev.location = body.location.trim();
      if (Array.isArray(body.present_npcs)) {
        ev.present_npcs = body.present_npcs.map(String).filter(Boolean);
      } else if (typeof body.present_npcs_text === "string") {
        ev.present_npcs = body.present_npcs_text
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/event/delete") {
      const body = await readBody(req);
      const eventId = Number(body.id);
      session.events = session.events.filter((e) => e.id !== eventId);
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    // Helper to resolve either an NPC or the Protagonist ("char_protagonist")
    const resolveTargetCharacter = (npcId: string) => {
      if (npcId === "char_protagonist" || npcId === "protagonist") {
        const p = session.world.protagonist;
        if (!Array.isArray(p.memories)) p.memories = [];
        if (!Array.isArray(p.diary_entries)) p.diary_entries = [];
        return {
          isProtagonist: true,
          id: "char_protagonist",
          name: p.name,
          age: p.age,
          faceclaim: p.faceclaim,
          bio: p.description || `Protagonist of ${session.world.name}`,
          personality: p.personality || "Self-determined protagonist",
          voice_and_tics: "Protagonist voice",
          private_agenda: "Navigate the world on their own terms",
          is_present: true,
          memories: p.memories,
          diary_entries: p.diary_entries,
          setMemories: (m: NPCMemory[]) => {
            p.memories = m;
          },
          setDiaries: (d: NPCDiaryEntry[]) => {
            p.diary_entries = d;
          },
          setAvatar: (url: string) => {
            p.avatar_url = url;
          },
          visualTarget: p,
        };
      }
      const npc = session.npcs.find((n) => n.id === npcId);
      if (!npc) return null;
      if (!Array.isArray(npc.diary_entries)) npc.diary_entries = [];
      return {
        isProtagonist: false,
        id: npc.id,
        name: npc.name,
        age: npc.age,
        faceclaim: npc.faceclaim,
        bio: npc.psychology.bio,
        personality: npc.psychology.personality,
        voice_and_tics: npc.psychology.voice_and_tics,
        private_agenda: npc.psychology.private_agenda,
        is_present: npc.location_state.is_present,
        memories: npc.memories,
        diary_entries: npc.diary_entries,
        setMemories: (m: NPCMemory[]) => {
          npc.memories = m;
        },
        setDiaries: (d: NPCDiaryEntry[]) => {
          npc.diary_entries = d;
        },
        setAvatar: (url: string) => {
          (npc as NPCCard & { avatar_url?: string }).avatar_url = url;
        },
        visualTarget: npc,
      };
    };

    // EDIT, DELETE OR ADD NPC / PROTAGONIST MEMORIES (POST /api/npc/memory/update, /delete, /add)
    if (req.method === "POST" && url.pathname === "/api/npc/memory/update") {
      const body = await readBody(req);
      const npcId = String(body.npcId ?? "");
      const memoryId = Number(body.memoryId);
      const target = resolveTargetCharacter(npcId);
      const mem = target?.memories.find((m) => m.id === memoryId);
      if (!target || !mem) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Character or Memory not found" }));
        return;
      }
      if (typeof body.content === "string") mem.content = body.content.trim();
      if (typeof body.datetime === "string" && body.datetime.trim()) {
        mem.datetime = body.datetime.trim();
      }
      if (Array.isArray(body.tags)) {
        mem.tags = body.tags.map(String).filter(Boolean);
      } else if (typeof body.tags_text === "string") {
        mem.tags = body.tags_text
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
      mem.embedding = computeMemoryEmbedding(mem.content, mem.tags);
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/npc/memory/delete") {
      const body = await readBody(req);
      const npcId = String(body.npcId ?? "");
      const memoryId = Number(body.memoryId);
      const target = resolveTargetCharacter(npcId);
      if (target) {
        target.setMemories(target.memories.filter((m) => m.id !== memoryId));
        saveUserStoreToDisk();
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/npc/memory/add") {
      const body = await readBody(req);
      const npcId = String(body.npcId ?? "");
      const target = resolveTargetCharacter(npcId);
      if (!target) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Character not found" }));
        return;
      }
      const nextId =
        Math.max(
          600,
          ...(session.world.protagonist.memories || []).map((m) => m.id),
          ...session.npcs.flatMap((n) => n.memories.map((m) => m.id))
        ) + 1;
      const content = String(body.content || "I remember what happened in the scene.");
      const tags = String(body.tags_text || "custom")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      target.memories.push({
        id: nextId,
        npc_id: target.id,
        created_at_turn_id: session.chatHistory.length,
        branch_id: session.branchId,
        source_event_ids: [],
        content,
        datetime: String(body.datetime || `${session.world.tracked_variables.ingame_datetime.split(",")[0]} night`),
        tags,
        embedding: computeMemoryEmbedding(content, tags),
      });
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    // GRAYDIENT AI WORKFLOW DISCOVERY ENDPOINT (GET or POST /api/graydient/workflows)
    if ((req.method === "POST" || req.method === "GET") && url.pathname === "/api/graydient/workflows") {
      const body = req.method === "POST" ? await readBody(req) : {};
      if (
        typeof body.apiKey === "string" &&
        body.apiKey.trim() &&
        body.apiKey.trim() !== "•••SET•••"
      ) {
        providerSettings.graydientApiKey = body.apiKey.trim();
        providerSettings.imageProviderType = "graydient";
        saveUserStoreToDisk();
      }
      const result = await fetchGraydientWorkflows(providerSettings.graydientApiKey);
      cachedGraydientWorkflows = result.workflows;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          workflows: result.workflows,
          source: result.source,
          state: buildClientState(session),
        })
      );
      return;
    }

    // NPC OR PROTAGONIST SOCIAL PROFILE AVATAR UPLOAD OR GENERATION (POST /api/npc/avatar)
    if (req.method === "POST" && url.pathname === "/api/npc/avatar") {
      const body = await readBody(req);
      const npcId = String(body.npcId ?? "");
      const target = resolveTargetCharacter(npcId);
      if (!target) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Character not found" }));
        return;
      }

      // Case 1: User uploaded a custom image file (dataUrl)
      if (typeof body.dataUrl === "string" && body.dataUrl.startsWith("data:image/")) {
        const match = body.dataUrl.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
        if (match) {
          const ext = match[1] === "jpeg" ? "jpg" : match[1];
          const buf = Buffer.from(match[2], "base64");
          const genDir = path.join(__dirname, "public", "generated");
          if (!fs.existsSync(genDir)) fs.mkdirSync(genDir, { recursive: true });
          const fileName = `avatar_${target.id}_${Date.now()}.${ext}`;
          fs.writeFileSync(path.join(genDir, fileName), buf);
          target.setAvatar(`/generated/${fileName}`);
        } else {
          target.setAvatar(body.dataUrl);
        }
        saveUserStoreToDisk();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ state: buildClientState(session) }));
        return;
      }

      // Case 2: Generate portrait via configured Graydient / fal / ComfyUI provider (or stylized SVG portrait if no key configured)
      const portraitPrompt = `Close-up character portrait of ${formatCharacterVisualLine(target.visualTarget)}`;
      const initials = target.name
        .split(/\s+/)
        .map((w) => w[0])
        .join("")
        .slice(0, 2)
        .toUpperCase();
      const hue =
        target.name.split("").reduce((acc, c) => acc + c.charCodeAt(0) * 17, 0) % 360;
      const svgPortrait = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">
        <defs>
          <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="hsl(${hue}, 45%, 18%)"/>
            <stop offset="100%" stop-color="hsl(${(hue + 40) % 360}, 55%, 8%)"/>
          </linearGradient>
        </defs>
        <rect width="320" height="320" rx="28" fill="url(#bg)"/>
        <circle cx="160" cy="118" r="52" fill="rgba(255,255,255,0.14)" stroke="hsl(${hue}, 70%, 60%)" stroke-width="2.5"/>
        <path d="M72,285 C76,205 110,182 160,182 C210,182 244,205 248,285 Z" fill="rgba(255,255,255,0.12)" stroke="hsl(${hue}, 70%, 60%)" stroke-width="2.5"/>
        <text x="160" y="132" text-anchor="middle" fill="#ffffff" font-family="Inter, sans-serif" font-size="34" font-weight="700">${initials}</text>
        <rect x="20" y="246" width="280" height="54" rx="10" fill="rgba(5,7,9,0.82)"/>
        <text x="160" y="270" text-anchor="middle" fill="#f3f5f7" font-family="Inter, sans-serif" font-size="15" font-weight="600">${target.name.slice(0, 24)}</text>
        <text x="160" y="290" text-anchor="middle" fill="hsl(${hue}, 80%, 70%)" font-family="Inter, sans-serif" font-size="11.5">${target.faceclaim.slice(0, 28)}</text>
      </svg>`;
      const fallbackAvatar = `data:image/svg+xml;utf8,${encodeURIComponent(svgPortrait)}`;

      const renderedUrl = await generateLiveSceneImageOnTheFly(portraitPrompt, fallbackAvatar);
      target.setAvatar(renderedUrl);
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          avatarUrl: renderedUrl,
          usedProvider: renderedUrl !== fallbackAvatar ? providerSettings.imageProviderType : "svg_portrait",
          state: buildClientState(session),
        })
      );
      return;
    }

    // GENERATE, EDIT OR DELETE NPC / PROTAGONIST DIARY ENTRIES (POST /api/npc/diary/generate, /update, /delete)
    if (req.method === "POST" && url.pathname === "/api/npc/diary/generate") {
      const body = await readBody(req);
      const npcId = String(body.npcId ?? "");
      const target = resolveTargetCharacter(npcId);
      if (!target) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Character not found" }));
        return;
      }
      const nextDiaryId =
        Math.max(
          900,
          ...(session.world.protagonist.diary_entries || []).map((d) => d.id),
          ...session.npcs.flatMap((n) => (n.diary_entries || []).map((d) => d.id))
        ) + 1;
      const dateStr = session.world.tracked_variables.ingame_datetime;
      let title = `Personal Journal — ${dateStr.split(",")[0]}`;
      let mood = target.is_present ? "Vigilant & Tense" : "Calculating & Restless";
      let content = `Dear Diary — Tonight (${dateStr}) has been unforgettable. ${(target.memories || [])
        .slice(-2)
        .map((m) => m.content)
        .join(" ")} My focus remains clear: ${target.private_agenda}`;

      if (providerSettings.useLiveLLM && providerSettings.utilityAgent.apiKey) {
        try {
          const raw = await callLLM({
            config: providerSettings.utilityAgent,
            jsonMode: true,
            messages: [
              {
                role: "system",
                content: `You are the 1st-Person Character Diary Writer Agent. Write an authentic, private 1st-person diary entry ("Dear Diary...") for target_character in their exact personal speech/dialect/maturity level (${target.voice_and_tics}, age ${target.age}), reflecting on their recent memories and situation. Return JSON: { "title": string, "mood": string, "content": string }`,
              },
              {
                role: "user",
                content: JSON.stringify({
                  ingame_datetime: dateStr,
                  protagonist_name: session.world.protagonist.name,
                  target_character: {
                    name: target.name,
                    age: target.age,
                    bio: target.bio,
                    personality: target.personality,
                    voice_and_tics: target.voice_and_tics,
                    private_agenda: target.private_agenda,
                    memories: (target.memories || []).slice(-5),
                  },
                }),
              },
            ],
          });
          const parsed = JSON.parse(raw || "{}");
          if (parsed.title) title = String(parsed.title);
          if (parsed.mood) mood = String(parsed.mood);
          if (parsed.content) content = String(parsed.content);
        } catch (err) {
          console.error("NPC diary generation error:", err);
        }
      }

      target.diary_entries.push({
        id: nextDiaryId,
        npc_id: target.id,
        created_at_turn_id: session.chatHistory.length,
        branch_id: session.branchId,
        ingame_date: dateStr,
        mood,
        title,
        content,
        updated_private_agenda: target.private_agenda,
        tags: ["diary", dateStr.split(",")[0].trim()],
      });
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/npc/diary/update") {
      const body = await readBody(req);
      const npcId = String(body.npcId ?? "");
      const diaryId = Number(body.diaryId);
      const target = resolveTargetCharacter(npcId);
      const diary = (target?.diary_entries || []).find((d) => d.id === diaryId);
      if (!target || !diary) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Diary entry not found" }));
        return;
      }
      if (typeof body.title === "string") diary.title = body.title.trim();
      if (typeof body.mood === "string") diary.mood = body.mood.trim();
      if (typeof body.ingame_date === "string") diary.ingame_date = body.ingame_date.trim();
      if (typeof body.content === "string") diary.content = body.content.trim();
      saveUserStoreToDisk();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/npc/diary/delete") {
      const body = await readBody(req);
      const npcId = String(body.npcId ?? "");
      const diaryId = Number(body.diaryId);
      const target = resolveTargetCharacter(npcId);
      if (target) {
        target.setDiaries(target.diary_entries.filter((d) => d.id !== diaryId));
        saveUserStoreToDisk();
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    // Serve static frontend files from ./public
    const publicDir = path.join(__dirname, "public");
    const filePath =
      url.pathname === "/"
        ? path.join(publicDir, "index.html")
        : path.join(publicDir, url.pathname.replace(/^\/+/, ""));

    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const mimeMap: Record<string, string> = {
        ".html": "text/html; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".wav": "audio/wav",
        ".mp3": "audio/mpeg",
      };
      res.writeHead(200, { "Content-Type": mimeMap[ext] ?? "text/plain" });
      res.end(fs.readFileSync(filePath));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

const PORT = Number(process.env.PORT ?? 4321);
server.listen(PORT, "127.0.0.1", () => {
  console.log(`WorldForge RP MVP server running at http://127.0.0.1:${PORT}`);
});

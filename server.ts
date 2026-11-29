import http from "node:http";
import fs from "node:fs";
import path from "node:path";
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
import { callLLM, type LLMProviderConfig } from "./src/providers/llm.ts";
import { generateSceneImage, type ImageProviderConfig } from "./src/providers/image.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

export interface WorldSessionState {
  world: WorldCard;
  npcs: NPCCard[];
  events: WorldEvent[];
  chatHistory: ChatTurn[];
  macroStorySummary: string;
  activeThreadsLedger: string[];
  authorsNote: string;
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
      name: "Protagonist",
      pov_anchor: "the protagonist",
      age: 25,
      gender: "male",
      ethnicity: "European",
      faceclaim: "Henry Cavill",
      height_build: "tall, athletic build",
      hair: "short dark-brown hair",
      eyes: "blue eyes",
      distinguishing_marks: "none",
      garments: [
        "charcoal-grey wool coat (size L, regular fit, unbranded, solid)",
        "white cotton crewneck t-shirt (size L, regular fit, solid)",
        "dark-blue denim jeans (size L, straight fit, Levi's, solid)",
        "black leather boots",
      ],
      accessories: ["silver wristwatch on left wrist"],
    },
    tracked_variables: {
      ingame_datetime: "01-01-2025, 09:00",
      day_of_week: "Wednesday",
      time_mode: "live",
      macro_location: "Starting Region",
      micro_location: "Starting Location",
      weather: "Clear morning sky, crisp air",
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
    variable_definitions: structuredClone(DEFAULT_VARIABLE_DEFINITIONS),
    seed_npcs: [],
    lorebooks: [],
    first_message: "The simulation begins.",
  };
}

function initSession(card: WorldCard, hasStarted = false): WorldSessionState {
  const clonedCard = structuredClone(card);
  const npcs: NPCCard[] = structuredClone(clonedCard.seed_npcs ?? []).map((npc) => ({
    ...npc,
    voice_config: resolveNpcVoiceConfig(npc),
    diary_entries: npc.diary_entries ?? [],
    core_memory_summary: npc.core_memory_summary ?? [],
    agenda_progress_steps: npc.psychology.agenda_progress_steps ?? [],
  }));

  const snapshotStore = new TurnSnapshotStore();
  const state: WorldSessionState = {
    world: clonedCard,
    npcs,
    events: [],
    chatHistory: [],
    macroStorySummary: `Simulation initialized in ${clonedCard.name}.`,
    activeThreadsLedger: npcs.map((n) => `${n.name}: ${n.psychology.private_agenda}`),
    authorsNote:
      "Maintain strict POV & Agency lock on the protagonist. Render rich sensory detail across sight, sound, touch, temperature, and smell.",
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

// Start with ZERO pre-installed worlds so the user only sees worlds they create or import!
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
  chatAgent: LLMProviderConfig;
  utilityAgent: LLMProviderConfig;
  imageProviderType: "svg_preview" | "fal" | "comfyui" | "graydient";
  falApiKey: string;
  falEndpoint: string;
  comfyBaseUrl: string;
  graydientApiKey: string;
  graydientWorkflow: string;
} = {
  useLiveLLM: false,
  chatAgent: {
    provider: "openrouter",
    apiKey: process.env.OPENROUTER_API_KEY ?? "",
    model: "anthropic/claude-3.7-sonnet",
    temperature: 0.75,
    maxTokens: 2048,
    enablePromptCaching: true,
  },
  utilityAgent: {
    provider: "openrouter",
    apiKey: process.env.OPENROUTER_API_KEY ?? "",
    model: "google/gemini-2.5-flash",
    temperature: 0.2,
    maxTokens: 1500,
    enablePromptCaching: true,
  },
  imageProviderType: "svg_preview",
  falApiKey: process.env.FAL_KEY ?? "",
  falEndpoint: "fal-ai/flux/dev",
  comfyBaseUrl: "http://127.0.0.1:8188",
  graydientApiKey: process.env.GRAYDIENT_API_KEY ?? "",
  graydientWorkflow: "flux-dev",
};

// ============================================================================
// Helper: Realistic Date/Time & Action Cost Calculator
// ============================================================================
const DAYS_OF_WEEK = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function advanceIngameDatetime(
  currentStr: string,
  currentDayOfWeek: string,
  minutesToAdd: number
): { datetime: string; dayOfWeek: string; dayRolledOver: boolean; periodOfDay: string } {
  // Format: "21-12-2010, 14:20"
  const [datePart, timePart] = currentStr.split(",").map((s) => s.trim());
  const [dd, mm, yyyy] = (datePart || "21-12-2010").split("-").map(Number);
  const [hh, min] = (timePart || "14:20").split(":").map(Number);

  const dt = new Date(Date.UTC(yyyy || 2010, (mm || 12) - 1, dd || 21, hh || 14, min || 20));
  const prevDay = dt.getUTCDate();
  dt.setUTCMinutes(dt.getUTCMinutes() + minutesToAdd);

  const dayRolledOver = dt.getUTCDate() !== prevDay;
  const pad = (n: number) => String(n).padStart(2, "0");
  const newDateStr = `${pad(dt.getUTCDate())}-${pad(dt.getUTCMonth() + 1)}-${dt.getUTCFullYear()}, ${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}`;

  const hour = dt.getUTCHours();
  const periodOfDay =
    hour < 6
      ? "night"
      : hour < 12
        ? "morning"
        : hour < 18
          ? "afternoon"
          : hour < 22
            ? "evening"
            : "night";

  const dayOfWeek = DAYS_OF_WEEK[dt.getUTCDay()] ?? currentDayOfWeek;
  return { datetime: newDateStr, dayOfWeek, dayRolledOver, periodOfDay };
}

function calculateRealisticActionCost(userInput: string): {
  beats: string[];
  elapsedMinutes: number;
  ateFood: boolean;
  usedToilet: boolean;
  bathed: boolean;
  slept: boolean;
  exercisedOrWalked: boolean;
} {
  const rawBeats = userInput
    .split(/(?:,\s*then\s+|\s+then\s+|\s+and\s+then\s+|;\s*|\.\s+)/i)
    .map((b) => b.trim())
    .filter(Boolean);
  const beats = rawBeats.length > 0 ? rawBeats : [userInput.trim()];

  let elapsedMinutes = 0;
  let ateFood = false;
  let usedToilet = false;
  let bathed = false;
  let slept = false;
  let exercisedOrWalked = false;

  for (const beat of beats) {
    const low = beat.toLowerCase();
    if (/\b(sleep|go to bed|slept all night)\b/.test(low)) {
      elapsedMinutes += 480;
      slept = true;
    } else if (/\b(nap|rest for an hour)\b/.test(low)) {
      elapsedMinutes += 60;
      slept = true;
    } else if (/\b(eat|breakfast|lunch|dinner|feast|snack|drink tea|drink coffee|bifana)\b/.test(low)) {
      elapsedMinutes += 20;
      ateFood = true;
    } else if (/\b(piss|pee|urinate|toilet|bathroom|restroom|relieve)\b/.test(low)) {
      elapsedMinutes += 10;
      usedToilet = true;
    } else if (/\b(shower|bath|bathe|wash up)\b/.test(low)) {
      elapsedMinutes += 25;
      bathed = true;
    } else if (/\b(class|study|code|compile|build|assemble|work|library)\b/.test(low)) {
      elapsedMinutes += 45;
    } else if (/\b(walk|go to|head to|drive|ferry|corridor|great hall|docks|apartment)\b/.test(low)) {
      elapsedMinutes += 15;
      exercisedOrWalked = true;
    } else {
      elapsedMinutes += 10;
    }
  }

  return {
    beats,
    elapsedMinutes: Math.max(10, elapsedMinutes),
    ateFood,
    usedToilet,
    bathed,
    slept,
    exercisedOrWalked,
  };
}

function stepLadder<T extends readonly string[]>(
  current: T[number],
  ladder: T,
  delta: number
): T[number] {
  const idx = Math.max(0, ladder.indexOf(current));
  const nextIdx = Math.min(ladder.length - 1, Math.max(0, idx + delta));
  return ladder[nextIdx];
}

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

  const charSprites = params.characters
    .slice(0, 4)
    .map((c, idx) => {
      const total = Math.min(4, params.characters.length);
      const spacing = 1400 / (total + 1);
      const x = Math.round(260 + spacing * (idx + 1) - 150);
      const accent = c.isProtagonist ? "#10b981" : "#60a5fa";
      return `
      <g transform="translate(${x}, 310)">
        <!-- Atmospheric Character Silhouette & Spotlight -->
        <ellipse cx="150" cy="490" rx="135" ry="26" fill="rgba(0,0,0,0.55)"/>
        <path d="M90,480 C92,350 110,275 150,275 C190,275 208,350 210,480 Z" fill="rgba(15,23,28,0.92)" stroke="${accent}" stroke-width="1.5" stroke-opacity="0.55"/>
        <circle cx="150" cy="215" r="46" fill="rgba(18,26,32,0.95)" stroke="${accent}" stroke-width="1.8" stroke-opacity="0.7"/>
        <!-- Character Nameplate Tag -->
        <rect x="20" y="500" width="260" height="64" rx="8" fill="rgba(8,9,10,0.82)" stroke="rgba(255,255,255,0.12)" stroke-width="1"/>
        <text x="150" y="526" text-anchor="middle" fill="#f7f8f8" font-family="Inter, system-ui, sans-serif" font-size="15" font-weight="600">${c.name.slice(0, 26)}</text>
        <text x="150" y="548" text-anchor="middle" fill="${accent}" font-family="Inter, system-ui, sans-serif" font-size="12" font-weight="500">Faceclaim: ${c.faceclaim.slice(0, 28)}</text>
      </g>`;
    })
    .join("");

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
    <!-- Architectural Depth Horizon Lines -->
    <path d="M0,740 L420,620 L960,665 L1480,610 L1920,730 L1920,1080 L0,1080 Z" fill="rgba(7, 11, 14, 0.75)" stroke="rgba(255,255,255,0.05)"/>
    <line x1="0" y1="790" x2="1920" y2="790" stroke="rgba(16, 185, 129, 0.18)" stroke-width="1"/>
    <!-- Subtle Atmospheric Light Rays -->
    <polygon points="1380,0 1580,0 1120,1080 780,1080" fill="rgba(255,255,255,0.025)"/>
    <polygon points="980,0 1110,0 640,1080 420,1080" fill="rgba(16,185,129,0.025)"/>
    ${charSprites}
    <rect width="1920" height="1080" fill="url(#vignette)"/>
  </svg>`;

  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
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

  // 1. Pre-Turn Analysis: Action Costs, Beats, Garment Changes, Location & NPC Spawning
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

  // On-the-Fly NPC Spawning if user addresses a new named character (e.g. "speak with Professor Snape" or "ask Clerk Sofia")
  const spawnMatch = userInput.match(
    /\b(?:speak with|talk to|ask|meet|approach|call)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/
  );
  let newlySpawnedNpc: NPCCard | null = null;
  if (spawnMatch) {
    const candidateName = spawnMatch[1].trim();
    const alreadyExists =
      npcs.some((n) => n.name.toLowerCase().includes(candidateName.toLowerCase())) ||
      world.protagonist.name.toLowerCase().includes(candidateName.toLowerCase());

    if (!alreadyExists && !["The", "Great", "Hall", "Slytherin", "Barreiro"].includes(candidateName)) {
      const isLikelyFemale = /\b(sofia|inês|ines|maria|ana|clara|elena|hannah|susan|padma|parvati|pansy|millicent|hermione|ginny|luna|madam|witch|waitress|girl|woman|lady|sister|mother)\b/i.test(
        candidateName
      );
      const genderCandidates = REAL_ACTOR_POOL.filter(
        (a) => a.gender === (isLikelyFemale ? "female" : "male")
      );
      const poolActor = genderCandidates[npcs.length % genderCandidates.length] ?? REAL_ACTOR_POOL[0];
      newlySpawnedNpc = {
        id: `npc_${candidateName.toLowerCase().replace(/\s+/g, "_")}_${Date.now().toString().slice(-3)}`,
        name: candidateName,
        age: poolActor.minor ? 15 : 32,
        gender: poolActor.gender,
        ethnicity: world.id.includes("hogwarts") ? "white British" : "white Portuguese",
        faceclaim: enforceFaceclaimLock(poolActor.name, undefined, poolActor.minor),
        is_minor: poolActor.minor,
        physical: {
          height_build: "medium build, attentive posture",
          hair: "dark chestnut hair neatly styled",
          eyes: "sharp hazel eyes",
          facial_features: "expressive cheekbones",
          distinguishing_marks: "faint scar along left thumb",
        },
        visual_state: {
          garments: [
            "charcoal-grey tailored wool coat (size M, regular fit, unbranded, solid)",
            "crisp white cotton collared shirt (size M, slim fit, solid)",
            "dark-navy wool trousers (size M, straight fit)",
            "black polished leather derby shoes",
          ],
          accessories: ["brushed-silver wristwatch on left wrist"],
          current_position: `standing three paces from ${world.protagonist.pov_anchor}`,
        },
        psychology: {
          bio: `Resident encountered at ${world.tracked_variables.micro_location}.`,
          personality: "Pragmatic, observant, cautious with strangers, protective of local interests",
          voice_and_tics: "Measured cadence; glances toward the doorway before answering direct questions",
          likes: ["quiet negotiations", "strong coffee"],
          dislikes: ["unannounced interruptions", "broken promises"],
          fears: ["Being drawn into reckless schemes"],
          private_agenda: `Protect their standing at ${world.tracked_variables.micro_location} while gauging ${world.protagonist.pov_anchor}'s intentions.`,
          agenda_progress_steps: ["Initial encounter in scene"],
        },
        location_state: {
          current_location: world.tracked_variables.micro_location,
          is_present: true,
          current_activity: `Speaking with ${world.protagonist.name}`,
        },
        unconsolidated_event_ids: [],
        memories: [],
        diary_entries: [],
      };
      newlySpawnedNpc.voice_config = resolveNpcVoiceConfig(newlySpawnedNpc);
      npcs.push(newlySpawnedNpc);
    }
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

  // 4. Generate Prose (Live LLM if configured, else Rich Deterministic Simulation Engine)
  const presentNpcs = npcs.filter((n) => n.location_state.is_present);
  const offscreenNpcs = npcs.filter((n) => !n.location_state.is_present);

  let assistantProse = "";
  if (providerSettings.useLiveLLM && providerSettings.chatAgent.apiKey) {
    assistantProse = await callLLM({
      config: providerSettings.chatAgent,
      messages: [
        { role: "system", content: compiledStack.cachedStaticPrefix, cacheControl: true },
        { role: "system", content: compiledStack.dynamicContext },
        ...compiledStack.recentChatTurns.flatMap((t) => [
          { role: "user" as const, content: t.user_input },
          { role: "assistant" as const, content: t.assistant_prose },
        ]),
        { role: "user", content: `${userInput}\n\n---\n\n${compiledStack.postHistoryContext}` },
      ],
    });
  } else {
    // Rich Sensory Multi-Beat Simulation Prose (respecting POV & Agency Lock)
    const beatParagraphs = actionAnalysis.beats.map((beat, idx) => {
      const leadNpc = presentNpcs[idx % Math.max(1, presentNpcs.length)];
      if (isTimeAdvanceButton) {
        return `Time moves across ${world.tracked_variables.micro_location} in palpable, measured increments (${timeAdvanceLabel ?? `+${elapsedMinutes} min`}). The quality of light shifts toward ${timeStep.periodOfDay} as ${world.tracked_variables.weather.toLowerCase()}. Every ambient detail registers with physical weight: the subtle cooling of surfaces, the steady rhythm of breathing, and the shifting sensation of bodily needs (${world.tracked_variables.vitals.hunger.toLowerCase()} stomach, ${world.tracked_variables.vitals.energy.toLowerCase()} limbs).`;
      }
      if (leadNpc) {
        const memHint = leadNpc.memories.at(-1)
          ? ` Remembering how "${leadNpc.memories.at(-1)!.content.slice(0, 75)}...",`
          : "";
        return `[Beat ${idx + 1}: ${beat}] — Inside ${world.tracked_variables.micro_location}, the air carries the cool texture of ${world.tracked_variables.weather.toLowerCase()}. As the action unfolds, ${leadNpc.name} (${leadNpc.psychology.voice_and_tics.toLowerCase()})${memHint} shifts position (${leadNpc.visual_state.current_position}). "${
          idx === 0
            ? `You actually came through—look at the state of things here before anyone else notices.`
            : `Wait a second. If we do that now, what's our next move?`
        }" ${leadNpc.name} says, eyes fixed on ${world.protagonist.pov_anchor}, leaving the next decision entirely in ${world.protagonist.pov_anchor}'s hands.`;
      }
      return `[Beat ${idx + 1}: ${beat}] — The physical space of ${world.tracked_variables.micro_location} responds immediately: footsteps echo against the floor, the light catches the fabric of ${world.protagonist.garments[0] ?? "the outfit"}, and the clock advances to ${timeStep.datetime} (${timeStep.periodOfDay}). The world settles into an expectant pause, awaiting ${world.protagonist.pov_anchor}'s next choice.`;
    });
    assistantProse = beatParagraphs.join("\n\n");
  }

  // 5. Extract On-Screen Atomic Event + Sequential Causal Off-Screen NPC Events
  let nextEventId = (events.at(-1)?.id ?? 120) + 1;
  const newEvents: WorldEvent[] = [];

  // On-screen event (only present NPCs witness it!)
  const onscreenEvent: WorldEvent = {
    id: nextEventId++,
    turn_id: nextTurnId,
    branch_id: session.branchId,
    scope: "onscreen",
    event_type: isTimeAdvanceButton ? "time_advance" : "scene_interaction",
    content: isTimeAdvanceButton
      ? `Time advanced by ${elapsedMinutes} minutes (${timeAdvanceLabel ?? "simulation"}) at ${world.tracked_variables.micro_location}.`
      : `${world.protagonist.name} enacted: "${userInput}" at ${world.tracked_variables.micro_location}${
          presentNpcs.length ? ` with ${presentNpcs.map((n) => n.name).join(", ")}` : ""
        }.`,
    present_npcs: presentNpcs.map((n) => n.id),
    location: world.tracked_variables.micro_location,
    ingame_date: world.tracked_variables.ingame_datetime,
  };
  newEvents.push(onscreenEvent);

  // Sequential Off-Screen Causal Event (for off-screen NPCs — strictly isolated from protagonist prose!)
  const offscreenBeatsText: string[] = [];
  if (offscreenNpcs.length > 0) {
    const primaryOffscreen = offscreenNpcs[(nextTurnId - 1) % offscreenNpcs.length];
    const coLocatedOffscreen = offscreenNpcs.filter(
      (n) =>
        n.id !== primaryOffscreen.id &&
        n.location_state.current_location === primaryOffscreen.location_state.current_location
    );
    const participants = [primaryOffscreen, ...coLocatedOffscreen];

    const lastNpcEvent = [...events]
      .reverse()
      .find((e) => e.present_npcs.includes(primaryOffscreen.id));

    const stepNum = (primaryOffscreen.psychology.agenda_progress_steps?.length ?? 0) + 1;
    const newStepText = `Step ${stepNum} (${timeStep.datetime}): Advanced agenda "${primaryOffscreen.psychology.private_agenda.slice(0, 55)}..." at ${primaryOffscreen.location_state.current_location}`;
    primaryOffscreen.psychology.agenda_progress_steps = [
      ...(primaryOffscreen.psychology.agenda_progress_steps ?? []),
      newStepText,
    ];
    primaryOffscreen.location_state.current_activity = newStepText;

    const offscreenEventContent = lastNpcEvent
      ? `Building directly on Event #${lastNpcEvent.id} ("${lastNpcEvent.content.slice(0, 60)}..."), ${primaryOffscreen.name} continued pursuing their private agenda at ${primaryOffscreen.location_state.current_location}: ${primaryOffscreen.psychology.private_agenda}`
      : `${primaryOffscreen.name} pursued their private agenda at ${primaryOffscreen.location_state.current_location}: ${primaryOffscreen.psychology.private_agenda}`;

    const offscreenEv: WorldEvent = {
      id: nextEventId++,
      turn_id: nextTurnId,
      branch_id: session.branchId,
      scope: "offscreen",
      previous_event_id: lastNpcEvent?.id,
      event_type: "offscreen_progression",
      content: offscreenEventContent,
      present_npcs: participants.map((p) => p.id),
      location: primaryOffscreen.location_state.current_location,
      ingame_date: world.tracked_variables.ingame_datetime,
    };
    newEvents.push(offscreenEv);
    offscreenBeatsText.push(
      `📍 ${primaryOffscreen.location_state.current_location} (Causal Chain ${
        lastNpcEvent ? `from #${lastNpcEvent.id}` : "Start"
      }): ${offscreenEventContent}`
    );
  }

  events.push(...newEvents);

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
            { role: "system", content: editablePrompts.memorySynthesizer },
            {
              role: "user",
              content: JSON.stringify({
                target_npc: {
                  id: npc.id,
                  name: npc.name,
                  personality: npc.psychology.personality,
                  private_agenda: npc.psychology.private_agenda,
                },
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
          datetime: parsed.datetime ?? `${timeStep.datetime.split(",")[0]} ${timeStep.periodOfDay}`,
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

  // 8. Visual Agent Pass (Enforcing Faceclaims + Explicit Garment Colours + 3D Scene Render)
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

  const txt2imgPrompt = `Cinematic 3D-aware medium shot at ${world.tracked_variables.micro_location}, ${world.tracked_variables.macro_location}. Time: ${world.tracked_variables.ingame_datetime} (${timeStep.periodOfDay}). Atmosphere: ${world.tracked_variables.weather}. Characters in scene: ${visualLines.join(" | ")}`;

  let imageUrl = generateSvgSceneDataUrl({
    worldName: world.name,
    location: world.tracked_variables.micro_location,
    datetime: world.tracked_variables.ingame_datetime,
    weather: world.tracked_variables.weather,
    characters: [
      {
        name: world.protagonist.name,
        faceclaim: world.protagonist.faceclaim,
        isProtagonist: true,
      },
      ...presentNpcs.map((n) => ({ name: n.name, faceclaim: n.faceclaim })),
    ],
  });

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
      const liveImg = await generateSceneImage(imgConfig, { positivePrompt: txt2imgPrompt });
      imageUrl = liveImg.imageUrl;
    } catch {
      // Keep SVG fallback preview if remote image provider key is not configured
    }
  }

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
    image_url: imageUrl,
    txt2img_prompt: txt2imgPrompt,
  };

  session.hasStarted = true;
  session.lastPlayedAt = new Date().toISOString();
  chatHistory.push(turnRecord);

  // 9. Save Immutable Turn Snapshot for Swipe / Rollback / Worldline Branching
  session.snapshotStore.saveSnapshot({
    turnId: nextTurnId,
    branchId: session.branchId,
    world,
    npcs,
    macroStorySummary: session.macroStorySummary,
    activeThreadsLedger: session.activeThreadsLedger,
  });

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
    },
  });

  const initialSceneBanner = generateSvgSceneDataUrl({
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

  return {
    activeWorldId,
    activeLorebookId,
    lorebooksLibrary: Array.from(lorebookLibrary.values()),
    initialSceneBanner,
    availableWorlds: Array.from(sessions.values()).map((s) => ({
      id: s.world.id,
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
    macroStorySummary: session.macroStorySummary,
    activeThreadsLedger: session.activeThreadsLedger,
    editablePrompts,
    providerSettings: {
      ...providerSettings,
      chatAgent: { ...providerSettings.chatAgent, apiKey: providerSettings.chatAgent.apiKey ? "•••SET•••" : "" },
    },
    voicePresets: DEFAULT_VOICE_PRESETS,
    compiledPromptPreview: {
      cachedStaticPrefix: compiledStack.cachedStaticPrefix,
      dynamicContext: compiledStack.dynamicContext,
      postHistoryContext: compiledStack.postHistoryContext,
      activatedLorebookEntries: compiledStack.activatedLorebookEntries,
      estimatedCachedTokens: Math.ceil(compiledStack.cachedStaticPrefix.length / 4),
      estimatedDynamicTokens: Math.ceil(
        (compiledStack.dynamicContext.length + compiledStack.postHistoryContext.length) / 4
      ),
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
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    const session = sessions.get(activeWorldId) ?? fallbackSession;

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
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(sessions.get(activeWorldId)!)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/world/delete") {
      const body = await readBody(req);
      const targetId = String(body.worldId ?? "");
      sessions.delete(targetId);
      if (activeWorldId === targetId) {
        activeWorldId = Array.from(sessions.keys())[0] ?? "";
      }
      const nextSess = sessions.get(activeWorldId) ?? fallbackSession;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(nextSess)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/world/create") {
      const body = await readBody(req);
      const id = String(body.id || `world_${Date.now()}`);
      const isMinor = Number(body.protagonist_age || 25) < 18;
      const garmentsInput = Array.isArray(body.garments)
        ? body.garments.map(String).filter(Boolean)
        : String(body.garments_text || "charcoal-grey cotton jacket (size L, regular fit, unbranded, solid)\ndark-blue denim jeans (size L, straight fit, Levi's, solid)")
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean);
      const accessoriesInput = Array.isArray(body.accessories)
        ? body.accessories.map(String).filter(Boolean)
        : String(body.accessories_text || "silver wristwatch on left wrist")
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean);

      const customVars: Record<string, unknown> =
        typeof body.custom_variables === "object" && body.custom_variables !== null
          ? (body.custom_variables as Record<string, unknown>)
          : {};

      const customVarDefs: WorldCard["variable_definitions"] = Array.isArray(body.variable_definitions)
        ? (body.variable_definitions as WorldCard["variable_definitions"])
        : [...DEFAULT_VARIABLE_DEFINITIONS];

      const attachedBookIds = Array.isArray(body.attached_lorebook_ids)
        ? body.attached_lorebook_ids.map(String)
        : [];
      const attachedBooks = attachedBookIds
        .map((bid) => lorebookLibrary.get(bid))
        .filter((b): b is SillyTavernLorebook & { id: string } => Boolean(b));

      const newCard: WorldCard = {
        id,
        name: String(body.name || "Untitled World"),
        version: "1.0.0",
        author: "User",
        description: String(body.description || "A custom roleplaying universe."),
        world_rules: String(body.world_rules || "Realistic world simulation with autonomous NPCs."),
        protagonist: {
          id: "char_protagonist",
          name: String(body.protagonist_name || "Protagonist"),
          pov_anchor: String(body.pov_anchor || "the protagonist"),
          age: Number(body.protagonist_age || 25),
          gender: String(body.protagonist_gender || "male"),
          ethnicity: String(body.protagonist_ethnicity || "European"),
          faceclaim: enforceFaceclaimLock(
            String(body.protagonist_faceclaim || "Henry Cavill"),
            "Henry Cavill",
            isMinor
          ),
          height_build: String(body.height_build || "tall, athletic build"),
          hair: String(body.hair || "short dark hair"),
          eyes: String(body.eyes || "blue eyes"),
          distinguishing_marks: String(body.distinguishing_marks || "none"),
          garments: enforceGarmentListSpecificity(garmentsInput, [
            "charcoal-grey jacket (size L, regular fit)",
          ]),
          accessories: enforceGarmentListSpecificity(accessoriesInput, ["silver wristwatch"]),
        },
        tracked_variables: {
          ingame_datetime: String(body.ingame_datetime || "01-01-2025, 09:00"),
          day_of_week: String(body.day_of_week || "Wednesday"),
          time_mode: "live",
          macro_location: String(body.macro_location || "Macro Location"),
          micro_location: String(body.micro_location || "Starting Scene"),
          weather: String(body.weather || "Clear sky, crisp breeze"),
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
        seed_npcs: Array.isArray(body.seed_npcs) ? (body.seed_npcs as NPCCard[]) : [],
        lorebooks: attachedBooks,
        first_message: String(
          body.first_message ||
            "The simulation begins. The world around you is alive and waiting for your first move."
        ),
      };
      sessions.set(id, initSession(newCard, Boolean(body.startImmediately ?? false)));
      activeWorldId = id;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(sessions.get(activeWorldId)!)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/world/update") {
      const body = await readBody(req);
      if (typeof body.name === "string" && body.name.trim()) session.world.name = body.name.trim();
      if (typeof body.description === "string") session.world.description = body.description;
      if (typeof body.world_rules === "string") session.world.world_rules = body.world_rules;
      if (typeof body.first_message === "string") session.world.first_message = body.first_message;
      if (typeof body.weather === "string") session.world.tracked_variables.weather = body.weather;
      if (typeof body.ingame_datetime === "string") {
        session.world.tracked_variables.ingame_datetime = body.ingame_datetime;
      }

      if (body.protagonist && typeof body.protagonist === "object") {
        const p = body.protagonist as Record<string, unknown>;
        const age = Number(p.age ?? session.world.protagonist.age);
        session.world.protagonist = {
          ...session.world.protagonist,
          name: String(p.name ?? session.world.protagonist.name),
          pov_anchor: String(p.pov_anchor ?? session.world.protagonist.pov_anchor),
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
      }

      if (Array.isArray(body.variable_definitions)) {
        session.world.variable_definitions = body.variable_definitions as WorldCard["variable_definitions"];
      }

      if (Array.isArray(body.attached_lorebook_ids)) {
        session.world.lorebooks = body.attached_lorebook_ids
          .map((bid) => lorebookLibrary.get(String(bid)))
          .filter((b): b is SillyTavernLorebook & { id: string } => Boolean(b));
      }

      if (body.vitals && typeof body.vitals === "object") {
        session.world.tracked_variables.vitals = sanitizeVitalsLadders(
          body.vitals as Partial<typeof session.world.tracked_variables.vitals>,
          session.world.tracked_variables.vitals
        );
      }
      if (typeof body.micro_location === "string") {
        session.world.tracked_variables.micro_location = body.micro_location;
      }
      if (typeof body.macro_location === "string") {
        session.world.tracked_variables.macro_location = body.macro_location;
      }
      if (typeof body.authorsNote === "string") {
        session.authorsNote = body.authorsNote;
      }
      if (body.custom && typeof body.custom === "object") {
        session.world.tracked_variables.custom = {
          ...(body.replaceCustom ? {} : session.world.tracked_variables.custom),
          ...(body.custom as Record<string, unknown>),
        };
      }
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
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildClientState(session)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lorebook/delete") {
      const body = await readBody(req);
      const targetId = String(body.lorebookId ?? activeLorebookId);
      lorebookLibrary.delete(targetId);
      if (activeLorebookId === targetId) {
        activeLorebookId = Array.from(lorebookLibrary.keys())[0] ?? "";
      }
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
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ entry, state: buildClientState(session) }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/lorebook/entry/delete") {
      const body = await readBody(req);
      const book = lorebookLibrary.get(String(body.lorebookId || activeLorebookId));
      if (book && body.uid !== undefined) {
        delete book.entries[String(body.uid)];
      }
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

    if (req.method === "POST" && url.pathname === "/api/providers/update") {
      const body = await readBody(req);
      if (typeof body.useLiveLLM === "boolean") providerSettings.useLiveLLM = body.useLiveLLM;
      if (typeof body.imageProviderType === "string") {
        providerSettings.imageProviderType = body.imageProviderType as typeof providerSettings.imageProviderType;
      }
      if (body.chatAgent && typeof body.chatAgent === "object") {
        const ca = body.chatAgent as Record<string, unknown>;
        providerSettings.chatAgent = {
          ...providerSettings.chatAgent,
          provider: (ca.provider as "openrouter" | "nanogpt") ?? providerSettings.chatAgent.provider,
          model: String(ca.model ?? providerSettings.chatAgent.model),
          apiKey:
            typeof ca.apiKey === "string" && ca.apiKey !== "•••SET•••"
              ? ca.apiKey
              : providerSettings.chatAgent.apiKey,
        };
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

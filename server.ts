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
import { computeMemoryEmbedding, rankNpcMemoriesHybrid } from "./src/engine/vector-memory.ts";

let cachedGraydientWorkflows: GraydientWorkflowInfo[] = [...CURATED_GRAYDIENT_WORKFLOWS];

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
      name: "Protagonist",
      pov_anchor: "the protagonist",
      description: "",
      personality: "",
      age: 18,
      gender: "female",
      ethnicity: "European",
      faceclaim: "Abigail Cowen",
      height_build: "slim build",
      hair: "long auburn hair",
      eyes: "green eyes",
      distinguishing_marks: "none",
      garments: [],
      accessories: [],
      unconsolidated_event_ids: [],
      memories: [],
      diary_entries: [],
    },
    tracked_variables: {
      ingame_datetime: "31-07-1991, 23:55",
      day_of_week: "Wednesday",
      time_mode: "live",
      macro_location: "UK",
      micro_location: "Starting Scene",
      weather: "Clear sky",
      vitals: {
        hunger: "Full",
        energy: "Rested",
        hygiene: "Fresh",
        bladder_bowel: "Fine",
        arousal: "Unaroused",
        health: "Healthy",
      },
      custom: {
        protagonist_age: 18,
      },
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

/**
 * Ensures there are at least 4–5 distinct off-screen locations with strictly off-screen NPCs
 * (`is_present: false` and `current_location !== world.tracked_variables.micro_location`)
 * so the Multi-Location Off-Screen Simulator can simulate 4–5 active world locations every turn.
 */
function ensureOffscreenWorldLocationsAndActors(world: WorldCard, npcs: NPCCard[]): void {
  const onScreenLoc = (world.tracked_variables.micro_location || "").toLowerCase().trim();
  // Enforce anti-omnipresence: any NPC marked is_present: false MUST NOT be at the protagonist's micro_location
  for (const n of npcs) {
    if (!n.location_state.is_present && n.location_state.current_location.toLowerCase().trim() === onScreenLoc) {
      n.location_state.current_location = `${world.tracked_variables.macro_location} — Remote District`;
    }
  }

  const isWizarding =
    world.name.toLowerCase().includes("wizard") ||
    world.name.toLowerCase().includes("potter") ||
    world.description.toLowerCase().includes("hogwarts");

  const defaultOffscreenPool: Array<{
    name: string;
    age: number;
    gender: string;
    ethnicity: string;
    faceclaim: string;
    height_build: string;
    hair: string;
    eyes: string;
    facial_features: string;
    distinguishing_marks: string;
    garments: string[];
    accessories: string[];
    location: string;
    bio: string;
    voice: string;
    agenda: string;
  }> = isWizarding
    ? [
        {
          name: "Albus Dumbledore",
          age: 110,
          gender: "male",
          ethnicity: "white British",
          faceclaim: "Richard Harris",
          height_build: "tall and slender, thin aged frame",
          hair: "waist-length silver-white hair and long silver-white beard tucked into belt",
          eyes: "bright piercing light-blue eyes behind half-moon spectacles",
          facial_features: "deeply lined weathered face, long crooked nose that looks broken at least twice, serene half-smile",
          distinguishing_marks: "scar above left knee shaped like the London Underground map",
          garments: [
            "floor-length midnight-purple velvet wizard robes embroidered with silver crescent moons and stars (size L, flowing tailored fit, heavy velvet)",
            "high-collared cream silk tunic shirt underneath (size L, regular fit, silk)",
            "pointed dark-purple leather buckled boots",
          ],
          accessories: [
            "silver-wire half-moon spectacles perched on crooked nose",
            "fifteen-inch elder-wood wand with Thestral tail-hair core",
            "gold pocket watch with twelve hands and orbiting planets",
          ],
          location: "Hogwarts Castle — Headmaster's Office",
          bio: "Headmaster of Hogwarts School of Witchcraft and Wizardry who dispatched Hagrid to deliver Caroline Potter's letter.",
          voice: "Calm, measured, grandfatherly cadence with quiet gravity",
          agenda: "Monitor Hagrid's mission to retrieve Caroline Potter and fortify Hogwarts' protections around the Philosopher's Stone.",
        },
        {
          name: "Quirinus Quirrell",
          age: 28,
          gender: "male",
          ethnicity: "white British",
          faceclaim: "Ian Hart",
          height_build: "medium height, lean and hunched nervous build",
          hair: "concealed beneath a heavy wrapped purple cloth turban",
          eyes: "wide darting pale-hazel eyes with dark hollows underneath",
          facial_features: "pallid sunken cheeks, twitching lower lip, gaunt tense jawline",
          distinguishing_marks: "faint garlic odor clinging to his skin and collar",
          garments: [
            "tightly wrapped deep-violet silk turban around head (layered heavy silk, solid purple)",
            "high-necked black wool traveling cloak (size M, draped fit, coarse wool)",
            "charcoal-grey pinstriped worsted-wool waistcoat (size M, buttoned fit)",
            "wrinkled off-white linen collared shirt (size M, regular fit)",
            "dark-grey wool trousers (size M, straight fit)",
          ],
          accessories: [
            "nine-inch alder-wood wand with unicorn hair core tucked inside cloak sleeve",
            "folded parchment diagram of Gringotts subterranean vaults",
          ],
          location: "The Leaky Cauldron — Room 11 (London)",
          bio: "Nervous Defense Against the Dark Arts professor secretly hosting a weakened dark spirit beneath his purple turban.",
          voice: "Rapid, anxious stammer ('P-please, I m-must...')",
          agenda: "Reconnoiter Gringotts Vault 713's goblin wards before Dumbledore moves the package.",
        },
        {
          name: "Minerva McGonagall",
          age: 56,
          gender: "female",
          ethnicity: "white Scottish",
          faceclaim: "Maggie Smith",
          height_build: "tall, ramrod-straight posture, trim and sinewy build",
          hair: "jet-black hair pulled back into a tight, severe Victorian bun at the nape",
          eyes: "sharp dark-green eyes framed by square spectacles",
          facial_features: "high cheekbones, thin pursed lips, stern patrician nose, alert brow",
          distinguishing_marks: "faint spectacle-like markings around her eyes from Animagus form",
          garments: [
            "floor-length emerald-green Highland tartan wool over-robe (size M, tailored structured fit, heavy Scottish wool)",
            "black wool pointed witch's hat tilted slightly on head",
            "high-necked black silk blouse fastened at throat with a silver thistle brooch (size M, fitted)",
          ],
          accessories: [
            "square wire-rimmed spectacles",
            "nine-and-a-half-inch fir-wood wand with dragon heartstring core",
            "parchment scroll of 1991 Hogwarts first-year acceptance names and eagle-feather quill",
          ],
          location: "Hogwarts Castle — Deputy Headmistress's Study",
          bio: "Stern, principled Deputy Headmistress of Hogwarts and Head of Gryffindor House.",
          voice: "Crisp, clipped Scottish brogue; formal and no-nonsense",
          agenda: "Coordinate the 1991 first-year enrollment scrolls and verify Caroline Potter's safe extraction from the Dursleys.",
        },
        {
          name: "Severus Snape",
          age: 31,
          gender: "male",
          ethnicity: "white British",
          faceclaim: "Alan Rickman",
          height_build: "tall, thin, sallow-skinned and angular build with sweeping posture",
          hair: "shoulder-length lank, greasy jet-black hair parting like curtains around his face",
          eyes: "cold, fathomless black eyes",
          facial_features: "prominent hooked aquiline nose, sallow hollow cheeks, perpetual sneering curl at corner of mouth",
          distinguishing_marks: "faint faded Dark Mark concealed on left inner forearm beneath cuff",
          garments: [
            "billowing floor-length black wool teaching cloak (size L, sweeping wide cut, heavy matte wool)",
            "high-collared black buttoned frock coat with twenty jet-black buttons from throat to waist (size L, tailored fit, fine wool)",
            "narrow black wool trousers (size L, straight fit)",
            "black dragon-hide boots",
          ],
          accessories: [
            "thirteen-and-a-half-inch ebony-wood wand",
            "crystal phial of shimmering silver potion held between long ink-stained fingers",
          ],
          location: "Hogwarts Dungeons — Potions Master's Chambers",
          bio: "Potions Master at Hogwarts with a bitter history with James Potter and a fiercely guarded vow to protect Lily's child.",
          voice: "Low, silky, sneering baritone with deliberate pauses",
          agenda: "Brew the protective draughts for the third-floor corridor and watch Quirrell's suspicious nocturnal movements.",
        },
        {
          name: "Griphook",
          age: 48,
          gender: "male",
          ethnicity: "goblin (swarthy pale-olive skin)",
          faceclaim: "Warwick Davis",
          height_build: "short goblin stature, wiry and compact build",
          hair: "thinning coarse iron-grey hair swept back behind pointed ears",
          eyes: "gleaming slanted black eyes",
          facial_features: "long pointed nose, high domed forehead, wide mouth with sharp pointed teeth, long tapering ears",
          distinguishing_marks: "ink-stained long spindly fingers with pointed nails",
          garments: [
            "burgundy-red brocade goblin bank waistcoat with brass buttons (size S, tailored fit, silk brocade)",
            "crisp white linen dress shirt with rolled cuffs and black sleeve-garters (size S, fitted)",
            "charcoal-black tailored wool trousers (size S, straight fit)",
          ],
          accessories: [
            "heavy brass ring of Gringotts subterranean vault keys at belt",
            "enchanted silver lantern casting a cold blue beam",
          ],
          location: "Diagon Alley — Gringotts Wizarding Bank (Lower Vaults)",
          bio: "Senior vault keeper at Gringotts Wizarding Bank overseeing high-security subterranean vaults.",
          voice: "Sharp, raspy, businesslike cadence",
          agenda: "Tighten goblin patrols around High-Security Vault 713 following rumors of an impending break-in.",
        },
      ]
    : [
        {
          name: "Director Marcus Vance",
          age: 46,
          gender: "male",
          ethnicity: "Northern European",
          faceclaim: "Mads Mikkelsen",
          height_build: "tall, lean and broad-shouldered athletic build",
          hair: "silver-streaked ash-brown hair swept neatly back",
          eyes: "icy steel-grey eyes",
          facial_features: "razor-sharp cheekbones, thin scar along left eyebrow, stoic jawline",
          distinguishing_marks: "faint dueling scar across left cheekbone",
          garments: [
            "charcoal-grey three-piece Savile Row wool suit (size L, tailored slim fit, herringbone wool)",
            "crisp pale-blue Egyptian cotton dress shirt (size L, fitted)",
            "burgundy silk tie with silver tie-bar",
          ],
          accessories: ["platinum chronograph wristwatch on left wrist", "encrypted leather dossier"],
          location: `${world.tracked_variables.macro_location} — Central Command Office`,
          bio: "Regional power broker monitoring factions across the city.",
          voice: "Cool, clipped baritone",
          agenda: "Consolidate leverage over local operations before rival factions intervene.",
        },
        {
          name: "Elena Rostova",
          age: 29,
          gender: "female",
          ethnicity: "Eastern European",
          faceclaim: "Jodie Comer",
          height_build: "tall, lithe and agile build",
          hair: "shoulder-length honey-blonde wavy hair pinned back on one side",
          eyes: "calculating hazel-green eyes",
          facial_features: "expressive arched brows, high cheekbones, wry smirk",
          distinguishing_marks: "small mole below right collarbone",
          garments: [
            "oxblood-red leather trench coat (size S, belted fit, supple calfskin leather)",
            "black ribbed merino-wool turtleneck sweater (size S, form-fitting)",
            "dark-indigo slim-fit denim jeans (size S)",
          ],
          accessories: ["brass cipher key on a black cord", "compact silver field transceiver"],
          location: `${world.tracked_variables.macro_location} — Old Quarter Safe House`,
          bio: "Independent intelligence courier operating in the shadows.",
          voice: "Dry, quick-witted cadence",
          agenda: "Decrypt intercepted dispatches and secure an exit route.",
        },
        {
          name: "Inspector Arthur Pendelton",
          age: 52,
          gender: "male",
          ethnicity: "white British",
          faceclaim: "Gary Oldman",
          height_build: "medium height, wiry and slightly stooped build",
          hair: "tousled salt-and-pepper brown hair",
          eyes: "tired, observant amber-brown eyes behind wire-rimmed glasses",
          facial_features: "lined forehead, neatly trimmed greying moustache, weathered cheeks",
          distinguishing_marks: "nicotine stain on right index finger",
          garments: [
            "rumpled tan gabardine raincoat (size M, loose fit, water-stained cotton gabardine)",
            "brown tweed jacket with leather elbow patches (size M, regular fit, Harris tweed)",
            "off-white Oxford shirt with loosened striped tie",
          ],
          accessories: ["wire-rimmed reading glasses", "dog-eared leather casebook and fountain pen"],
          location: `${world.tracked_variables.macro_location} — Precinct Archives`,
          bio: "Veteran investigator piecing together recent disturbances.",
          voice: "Gravelly, world-weary tone",
          agenda: "Cross-reference witness statements from the night's incidents.",
        },
        {
          name: "Victor Thorne",
          age: 38,
          gender: "male",
          ethnicity: "white Irish",
          faceclaim: "Cillian Murphy",
          height_build: "medium height, lean and sinewy build",
          hair: "dark chestnut hair with an undercut cropped close at the sides",
          eyes: "striking ice-blue eyes",
          facial_features: "hollow cheeks, chiseled angular jaw, intense unblinking gaze",
          distinguishing_marks: "faint burn mark on back of right hand",
          garments: [
            "heavy navy-blue wool peacoat with upturned collar (size M, tailored fit, melton wool)",
            "charcoal-grey fisherman's knit sweater (size M, regular fit, heavy wool)",
            "black canvas work trousers (size M, straight fit)",
          ],
          accessories: ["black leather fingerless gloves", "steel shipping manifest clipboard"],
          location: `${world.tracked_variables.macro_location} — Waterfront Warehouse 4`,
          bio: "Logistics fixer managing nocturnal shipments.",
          voice: "Quiet, intense whisper",
          agenda: "Move sensitive cargo before dawn patrols arrive.",
        },
      ];

  // Upgrade any existing NPC that still had lazy placeholder physical strings ("distinctive build", "natural styled hair", etc.)
  for (const existingNpc of npcs) {
    const matchTemplate = defaultOffscreenPool.find(
      (c) => c.name.toLowerCase() === existingNpc.name.toLowerCase()
    );
    const hasLazyPhysicals =
      /distinctive build|natural styled hair|distinctive features|average build/i.test(
        `${existingNpc.physical?.height_build} ${existingNpc.physical?.hair} ${existingNpc.physical?.facial_features}`
      );
    if (matchTemplate && hasLazyPhysicals) {
      existingNpc.ethnicity = matchTemplate.ethnicity;
      existingNpc.physical = {
        height_build: matchTemplate.height_build,
        hair: matchTemplate.hair,
        eyes: matchTemplate.eyes,
        facial_features: matchTemplate.facial_features,
        distinguishing_marks: matchTemplate.distinguishing_marks,
      };
      existingNpc.visual_state = {
        garments: [...matchTemplate.garments],
        accessories: [...matchTemplate.accessories],
        current_position: `at ${existingNpc.location_state.current_location}`,
      };
    } else if (hasLazyPhysicals) {
      if (/distinctive build|average build/i.test(existingNpc.physical.height_build)) {
        existingNpc.physical.height_build =
          existingNpc.gender === "female"
            ? "tall, slender and poised build"
            : "tall, broad-shouldered and lean build";
      }
      if (/natural styled hair/i.test(existingNpc.physical.hair)) {
        existingNpc.physical.hair = "shoulder-length wavy dark-chestnut hair parted neatly";
      }
      if (/distinctive features/i.test(existingNpc.physical.facial_features || "")) {
        existingNpc.physical.facial_features = "sharp cheekbones, expressive brow, defined jawline";
      }
    }
  }

  // Ensure Present Scene NPCs from the Opening Scene / Prose exist with is_present = true!
  const combinedSceneText = `${world.first_message || ""} ${world.description || ""}`.toLowerCase();
  const defaultPresentPool: Array<{
    matchRegex: RegExp;
    name: string;
    age: number;
    gender: string;
    ethnicity: string;
    faceclaim: string;
    height_build: string;
    hair: string;
    eyes: string;
    facial_features: string;
    distinguishing_marks: string;
    garments: string[];
    accessories: string[];
    current_position: string;
    bio: string;
    voice: string;
    agenda: string;
  }> = isWizarding
    ? [
        {
          matchRegex: /\bvernon\b/i,
          name: "Vernon Dursley",
          age: 38,
          gender: "male",
          ethnicity: "white British",
          faceclaim: "Richard Griffiths",
          height_build: "large, heavy-set, beefy build with virtually no neck",
          hair: "thinning dark-brown hair, thick bushy walrus moustache",
          eyes: "small sharp dark eyes",
          facial_features: "red-faced, heavy jowls, thick furrowed brow",
          distinguishing_marks: "purple vein pulsing at temple when angry",
          garments: [
            "crumpled navy-blue wool striped dressing gown (size XXL, loose fit, Marks & Spencer)",
            "light-blue cotton button-up pyjama shirt (size XXL, regular fit)",
            "light-blue cotton pyjama trousers (size XXL, straight fit)",
          ],
          accessories: ["long double-barrelled hunting rifle held trembling in both hands"],
          current_position: "standing beside the armchair facing the blown-open front doorway, aiming his rifle",
          bio: "Caroline's abusive Muggle uncle who dragged the family to the Hut on the Rock to escape the Hogwarts letters.",
          voice: "Blustering, barking, outraged bark ('I warn you—I'm armed!')",
          agenda: "Drive away whoever just broke down the door and keep Caroline from learning the truth about her parents.",
        },
        {
          matchRegex: /\bpetunia\b/i,
          name: "Petunia Dursley",
          age: 35,
          gender: "female",
          ethnicity: "white British",
          faceclaim: "Fiona Shaw",
          height_build: "tall, bony, thin and angular build with an unusually long neck",
          hair: "neatly curled pale-blonde hair, slightly mussed from sleep",
          eyes: "wide, frightened pale-brown eyes",
          facial_features: "sharp pinched nose, thin pale lips, gaunt hollowed cheeks",
          distinguishing_marks: "bony clutching hands",
          garments: [
            "high-necked floral pastel-pink cotton nightgown (size S, ankle-length modest fit, Laura Ashley cotton)",
            "quilted cream housecoat wrapped tightly around shoulders (size S, belted fit)",
          ],
          accessories: ["thin patchwork blanket clutched to her chest"],
          current_position: "cowering pale and rigid beside the sofa, staring in terror at the shattered doorway",
          bio: "Lily Potter's resentful older Muggle sister who raised Caroline in neglect out of bitterness and fear of magic.",
          voice: "Shrill, trembling, breathless whisper",
          agenda: "Shield Dudley behind her and prevent the wizarding world from intruding on her family.",
        },
        {
          matchRegex: /\bdudley\b/i,
          name: "Dudley Dursley",
          age: 11,
          gender: "male",
          ethnicity: "white British",
          faceclaim: "Harry Melling (younger)",
          height_build: "short, very round, heavy-set stocky boyish build",
          hair: "thick straight dishwater-blonde hair",
          eyes: "small watery blue eyes wide with alarm",
          facial_features: "round pink cheeks, double chin, petulant mouth",
          distinguishing_marks: "none",
          garments: [
            "orange-and-grey striped cotton flannel pyjama top (size XL youth, snug fit)",
            "matching orange-and-grey striped cotton flannel pyjama bottoms (size XL youth)",
          ],
          accessories: ["crumpled sofa cushion clutched against his stomach"],
          current_position: "scrambling awake on the sagging moth-eaten sofa",
          bio: "Vernon and Petunia's spoiled, bullying eleven-year-old son.",
          voice: "Whiny, panicked eleven-year-old voice",
          agenda: "Hide behind his parents and avoid whatever giant figure just smashed the door.",
        },
        {
          matchRegex: /\b(?:hagrid|knock shook the hut|door exploded)\b/i,
          name: "Rubeus Hagrid",
          age: 62,
          gender: "male",
          ethnicity: "white British (Half-Giant)",
          faceclaim: "Robbie Coltrane",
          height_build: "enormous eleven-foot-tall, barrel-chested giant build filling the entire doorway",
          hair: "wild, tangled mane of bushy black hair and long shaggy beard covering most of his face",
          eyes: "warm, glinting black beetle-like eyes",
          facial_features: "weather-beaten ruddy cheeks, broad nose, craggy kind expression beneath tangled beard",
          distinguishing_marks: "massive trash-can-lid-sized hands",
          garments: [
            "enormous heavy moleskin overcoat with dozens of bulging pockets (oversized giant cut, ankle-length, coarse brown moleskin)",
            "coarse brown wool trousers tucked into heavy leather boots",
          ],
          accessories: [
            "pink silk umbrella concealing his broken oak wand",
            "thick yellowish parchment Hogwarts acceptance letter addressed in emerald ink to Caroline Potter",
            "slightly squashed white cardboard bakery box tied with string containing a homemade birthday cake",
          ],
          current_position: "stooping through the shattered doorframe out of the raging storm, holding the splintered wooden door",
          bio: "Keeper of Keys and Grounds at Hogwarts, fiercely loyal to Dumbledore and Lily & James Potter.",
          voice: "Booming, warm West Country dialect ('Couldn't make us a cup o' tea, could yeh?')",
          agenda: "Personally hand Caroline Potter her Hogwarts acceptance letter, tell her the truth about her heritage, and escort her to Diagon Alley.",
        },
      ]
    : [];

  for (const presCandidate of defaultPresentPool) {
    if (!presCandidate.matchRegex.test(combinedSceneText)) continue;
    const existingPres = npcs.find((n) => n.name.toLowerCase() === presCandidate.name.toLowerCase());
    if (!existingPres) {
      const spawnedPres: NPCCard = {
        id: `npc_${presCandidate.name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
        name: presCandidate.name,
        age: presCandidate.age,
        gender: presCandidate.gender,
        ethnicity: presCandidate.ethnicity,
        faceclaim: presCandidate.faceclaim,
        is_minor: presCandidate.age < 18,
        physical: {
          height_build: presCandidate.height_build,
          hair: presCandidate.hair,
          eyes: presCandidate.eyes,
          facial_features: presCandidate.facial_features,
          distinguishing_marks: presCandidate.distinguishing_marks,
        },
        visual_state: {
          garments: [...presCandidate.garments],
          accessories: [...presCandidate.accessories],
          current_position: presCandidate.current_position,
        },
        psychology: {
          bio: presCandidate.bio,
          personality: "In-character, reactive, driven by immediate motivations",
          voice_and_tics: presCandidate.voice,
          likes: [],
          dislikes: [],
          fears: [],
          private_agenda: presCandidate.agenda,
          agenda_progress_steps: [],
        },
        location_state: {
          current_location: world.tracked_variables.micro_location,
          is_present: true,
          current_activity: presCandidate.current_position,
        },
        unconsolidated_event_ids: [],
        memories: [],
        diary_entries: [],
        core_memory_summary: [],
      };
      spawnedPres.voice_config = resolveNpcVoiceConfig(spawnedPres);
      npcs.unshift(spawnedPres);
    } else {
      // Ensure existing present template NPC has concrete physicals and is marked present if in the Hut on the Rock
      if (world.tracked_variables.micro_location.toLowerCase().includes("hut")) {
        existingPres.location_state.is_present = true;
        existingPres.location_state.current_location = world.tracked_variables.micro_location;
      }
      if (/distinctive build|natural styled hair|distinctive features|average build/i.test(
        `${existingPres.physical?.height_build} ${existingPres.physical?.hair} ${existingPres.physical?.facial_features}`
      )) {
        existingPres.physical = {
          height_build: presCandidate.height_build,
          hair: presCandidate.hair,
          eyes: presCandidate.eyes,
          facial_features: presCandidate.facial_features,
          distinguishing_marks: presCandidate.distinguishing_marks,
        };
        existingPres.visual_state = {
          garments: [...presCandidate.garments],
          accessories: [...presCandidate.accessories],
          current_position: presCandidate.current_position,
        };
      }
    }
  }

  for (const candidate of defaultOffscreenPool) {
    const offscreenLocations = new Set(
      npcs.filter((n) => !n.location_state.is_present).map((n) => n.location_state.current_location)
    );
    if (offscreenLocations.size >= 5) break;
    const exists = npcs.some((n) => n.name.toLowerCase() === candidate.name.toLowerCase());
    if (!exists) {
      const spawned: NPCCard = {
        id: `npc_${candidate.name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
        name: candidate.name,
        age: candidate.age,
        gender: candidate.gender,
        ethnicity: candidate.ethnicity,
        faceclaim: candidate.faceclaim,
        is_minor: candidate.age < 18,
        physical: {
          height_build: candidate.height_build,
          hair: candidate.hair,
          eyes: candidate.eyes,
          facial_features: candidate.facial_features,
          distinguishing_marks: candidate.distinguishing_marks,
        },
        visual_state: {
          garments: [...candidate.garments],
          accessories: [...candidate.accessories],
          current_position: `at ${candidate.location}`,
        },
        psychology: {
          bio: candidate.bio,
          personality: "Focused, autonomous, driven by personal convictions",
          voice_and_tics: candidate.voice,
          likes: [],
          dislikes: [],
          fears: [],
          private_agenda: candidate.agenda,
          agenda_progress_steps: [],
        },
        location_state: {
          current_location: candidate.location,
          is_present: false,
          current_activity: candidate.agenda,
        },
        unconsolidated_event_ids: [],
        memories: [],
        diary_entries: [],
        core_memory_summary: [],
      };
      spawned.voice_config = resolveNpcVoiceConfig(spawned);
      npcs.push(spawned);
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
    model: discoveredNanoGptKey ? "deepseek-ai/DeepSeek-V3-0324" : "google/gemini-2.5-flash",
    temperature: 0.75,
    maxTokens: 2048,
    enablePromptCaching: true,
  },
  utilityAgent: {
    provider: discoveredNanoGptKey ? "nanogpt" : "openrouter",
    apiKey: discoveredNanoGptKey || discoveredApiKey,
    model: discoveredNanoGptKey ? "deepseek-ai/DeepSeek-V3-0324" : "google/gemini-2.5-flash",
    temperature: 0.2,
    maxTokens: 1500,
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
    const key = providerSettings.nanoGptApiKey || providerSettings.chatAgent.apiKey || discoveredNanoGptKey;
    providerSettings.chatAgent.apiKey = key;
    providerSettings.utilityAgent.provider = "nanogpt";
    providerSettings.utilityAgent.apiKey = key;
    providerSettings.utilityAgent.model = providerSettings.chatAgent.model;
  } else {
    const key = providerSettings.openRouterApiKey || providerSettings.chatAgent.apiKey || discoveredApiKey;
    providerSettings.chatAgent.apiKey = key;
    providerSettings.utilityAgent.provider = "openrouter";
    providerSettings.utilityAgent.apiKey = key;
    providerSettings.utilityAgent.model = providerSettings.chatAgent.model || "google/gemini-2.5-flash";
  }
}

/**
 * Calls the configured LLM provider and automatically falls back to the secondary provider if the primary throws an HTTP/model error.
 */
async function callLlmResilient(params: {
  config: LLMProviderConfig;
  messages: Parameters<typeof callLLM>[0]["messages"];
  jsonMode?: boolean;
  label?: string;
}): Promise<string> {
  try {
    return await callLLM(params);
  } catch (primaryErr) {
    const altProvider = params.config.provider === "nanogpt" ? "openrouter" : "nanogpt";
    const altKey =
      altProvider === "openrouter"
        ? providerSettings.openRouterApiKey || discoveredApiKey
        : providerSettings.nanoGptApiKey || discoveredNanoGptKey;
    const altModel =
      altProvider === "openrouter" ? "google/gemini-2.5-flash" : "deepseek-ai/DeepSeek-V3-0324";
    if (altKey && altKey.trim()) {
      wfLog(
        "LLM-FALLBACK",
        "warn",
        `Primary provider ${params.config.provider.toUpperCase()} (${params.config.model}) failed (${(primaryErr as Error).message.slice(0, 140)}). Falling back to ${altProvider.toUpperCase()} (${altModel})...`
      );
      return await callLLM({
        ...params,
        label: `${params.label || "LLM"} [Fallback→${altProvider}]`,
        config: {
          ...params.config,
          provider: altProvider,
          apiKey: altKey,
          model: altModel,
        },
      });
    }
    throw primaryErr;
  }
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
        sess.events = Array.isArray(wItem.events) ? wItem.events : [];
        sess.chatHistory = Array.isArray(wItem.chatHistory) ? wItem.chatHistory : [];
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

  const dt = new Date(
    Date.UTC(
      Number.isFinite(yyyy) ? yyyy : 2010,
      (Number.isFinite(mm) ? mm : 12) - 1,
      Number.isFinite(dd) ? dd : 21,
      Number.isFinite(hh) ? hh : 14,
      Number.isFinite(min) ? min : 20
    )
  );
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
      elapsedMinutes += 15;
      ateFood = true;
    } else if (/\b(piss|pee|urinate|toilet|bathroom|restroom|relieve)\b/.test(low)) {
      elapsedMinutes += 4;
      usedToilet = true;
    } else if (/\b(shower|bath|bathe|wash up)\b/.test(low)) {
      elapsedMinutes += 15;
      bathed = true;
    } else if (/\b(class|study|code|compile|build|assemble|work|library)\b/.test(low)) {
      elapsedMinutes += 30;
    } else if (/\b(walk|go to|head to|drive|ferry|corridor|great hall|docks|apartment)\b/.test(low)) {
      elapsedMinutes += 4;
      exercisedOrWalked = true;
    } else {
      // Normal conversation line, looking, hiding, or quick physical beat takes only 1-2 minutes!
      elapsedMinutes += 2;
    }
  }

  return {
    beats,
    elapsedMinutes: Math.max(1, Math.min(480, elapsedMinutes)),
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
 * Compiles a 1:1 faithful, hyper-detailed visual scene prompt representing the EXACT current scene prose,
 * room architecture, lighting, props, and every present character's exact pose, action, real-actor likeness, and attire.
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
  const presentNpcs = npcs.filter((n) => n.location_state.is_present);
  const p = world.protagonist;

  const protagonistSheet = {
    name: p.name,
    likeness: p.faceclaim,
    age: p.age,
    gender: p.gender,
    skin: p.ethnicity,
    build: p.height_build,
    hair: p.hair,
    eyes: p.eyes,
    marks: p.distinguishing_marks,
    clothes: (p.garments || []).map(stripGarmentMetadataNoise).join(", "),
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

  // Deterministic 1:1 scene-locked baseline prompt (used if offline or if LLM call fails)
  const cleanProseExcerpt = sceneProse
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .slice(-4)
    .join(" ")
    .slice(0, 360);

  const charDescriptions = [
    `${p.name} (${p.age}-year-old ${p.gender}, likeness of ${p.faceclaim}, ${p.height_build}, ${p.hair}, ${p.eyes}, wearing ${protagonistSheet.clothes}${protagonistSheet.accessories ? `, with ${protagonistSheet.accessories}` : ""})`,
    ...presentNpcSheets.map(
      (n) =>
        `${n.name} (${n.age}-year-old ${n.gender}, likeness of ${n.likeness}, ${n.build}, ${n.hair}, ${n.facial_features}, wearing ${n.clothes}${n.accessories ? `, holding/wearing ${n.accessories}` : ""}, ${n.spatial_position_and_pose})`
    ),
  ].join("; ");

  let compiledScenePrompt = `Cinematic 16:9 widescreen live-action film still inside ${world.tracked_variables.micro_location} (${world.tracked_variables.macro_location}), ${world.tracked_variables.weather}. Exact scene moment: ${cleanProseExcerpt}. Characters in frame: ${charDescriptions}. Photorealistic 35mm anamorphic cinematography, dramatic volumetric lighting, sharp focus on faces and expressions.`;

  if (providerSettings.useLiveLLM && providerSettings.utilityAgent.apiKey) {
    try {
      const rawDirector = await callLlmResilient({
        config: providerSettings.utilityAgent,
        label: "1:1 Scene Visual Director",
        messages: [
          {
            role: "system",
            content: `You are a Master 1:1 Visual Scene Director for a photorealistic widescreen (16:9) diffusion model (Flux / SDXL).
Your job is to convert the EXACT current scene prose + character visual sheets into a single, cohesive, 120-165 word visual image prompt that produces a 1:1 faithful representation of what is happening right now in the scene.
STRICT RULES:
1. Describe the EXACT physical action, poses, facial expressions, spatial positions, and room props happening right now in "current_scene_prose" (e.g., if a door was just blown off its hinges onto the floor, if someone is aiming a rifle, if someone is sitting on the floor under a blanket).
2. Include EVERY character in "present_characters" who is visibly in the scene right now, weaving their real-actor likeness ("likeness of <faceclaim>"), age, hair, eyes, build, and exact clothing colors/fabrics naturally into their action/pose description.
3. NEVER output database labels, pipes "|", brackets "[", "]", or clothing size tags ("size XL", "unbranded", "regular fit"). Write pure, vivid visual description!
4. Start with the camera framing, setting architecture, lighting, and atmosphere, then describe the foreground/midground characters and their exact poses/interactions from the prose.
5. Output ONLY the final prompt text (no markdown, no quotes, no preamble).`,
          },
          {
            role: "user",
            content: JSON.stringify({
              location: `${world.tracked_variables.micro_location}, ${world.tracked_variables.macro_location}`,
              datetime: world.tracked_variables.ingame_datetime,
              weather_and_lighting: world.tracked_variables.weather,
              latest_user_action: userAction || null,
              current_scene_prose: sceneProse,
              protagonist: protagonistSheet,
              present_characters: presentNpcSheets,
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
      wfLog("VISUAL-1TO1", "warn", `1:1 Visual Director LLM fallback used: ${(err as Error).message}`);
    }
  }

  wfLog("VISUAL-1TO1", "info", `Compiled 1:1 Scene Image Prompt (${compiledScenePrompt.length} chars, ${presentNpcs.length + 1} characters in frame)`, {
    microLocation: world.tracked_variables.micro_location,
    presentCharacters: [p.name, ...presentNpcs.map((n) => n.name)],
    compiledScenePrompt,
  });

  return compiledScenePrompt;
}

/**
 * Ensures any named characters present in the Opening Scene or latest prose are extracted and marked is_present: true.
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
  const knownNames = [world.protagonist.name, ...npcs.map((n) => n.name)];
  try {
    const raw = await callLlmResilient({
      config: providerSettings.utilityAgent,
      jsonMode: true,
      label: "Scene NPC Extractor",
      messages: [
        {
          role: "system",
          content: `You are the Scene Character Extractor Agent. Read the current scene text and identify all characters who are physically PRESENT in the scene right now (excluding the protagonist "${world.protagonist.name}").
For any character already in "known_npc_names" who is physically present in the scene text, list their name in "present_existing_names".
For any character physically in the scene text who is NOT yet in "known_npc_names", output a full, concrete character object in "new_present_npcs" (NEVER use vague words like "distinctive build", "distinctive features", or "natural styled hair" — give concrete height/build, hair length/color/style, facial anatomy, real actor faceclaim, and specific garments with color/fabric).
Return JSON:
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
        if (nameStr.toLowerCase() === world.protagonist.name.toLowerCase()) continue;
        const exists = npcs.find((n) => n.name.toLowerCase() === nameStr.toLowerCase());
        if (exists) {
          exists.location_state.is_present = true;
          exists.location_state.current_location = world.tracked_variables.micro_location;
          continue;
        }
        const npcAge = Number(rawNpc.age || 30);
        const npcMinor = npcAge < 18;
        const spawned: NPCCard = {
          id: `npc_${nameStr.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
          name: nameStr,
          age: npcAge,
          gender: String(rawNpc.gender || "male"),
          ethnicity: String(rawNpc.ethnicity || "white British"),
          faceclaim: enforceFaceclaimLock(
            String(rawNpc.faceclaim || "Richard Armitage"),
            "Richard Armitage",
            npcMinor
          ),
          is_minor: npcMinor,
          physical: {
            height_build: String(rawNpc.height_build || "tall, lean and poised build"),
            hair: String(rawNpc.hair || "shoulder-length wavy dark-chestnut hair"),
            eyes: String(rawNpc.eyes || "expressive dark-brown eyes"),
            facial_features: String(
              rawNpc.facial_features || "sharp cheekbones, expressive brow, defined jawline"
            ),
            distinguishing_marks: String(rawNpc.distinguishing_marks || "none"),
          },
          visual_state: {
            garments: enforceGarmentListSpecificity(
              Array.isArray(rawNpc.garments) ? rawNpc.garments.map(String) : [],
              ["tailored charcoal-grey wool coat (size L, regular fit, wool)"]
            ),
            accessories: Array.isArray(rawNpc.accessories) ? rawNpc.accessories.map(String) : [],
            current_position: String(rawNpc.current_position || `in ${world.tracked_variables.micro_location}`),
          },
          psychology: {
            bio: String(rawNpc.bio || `Present at ${world.tracked_variables.micro_location}.`),
            personality: String(rawNpc.personality || "Observant and reactive"),
            voice_and_tics: String(rawNpc.voice_and_tics || "Natural expressive cadence"),
            likes: [],
            dislikes: [],
            fears: [],
            private_agenda: String(rawNpc.private_agenda || "Respond to the unfolding scene."),
            agenda_progress_steps: [],
          },
          location_state: {
            current_location: world.tracked_variables.micro_location,
            is_present: true,
            current_activity: String(rawNpc.current_position || "In the scene"),
          },
          unconsolidated_event_ids: [],
          memories: [],
          diary_entries: [],
          core_memory_summary: [],
        };
        spawned.voice_config = resolveNpcVoiceConfig(spawned);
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

  // Ensure both Present Scene NPCs (from first_message / scene) and Off-Screen Locations exist BEFORE building the 9-Slot Prompt Stack!
  ensureOffscreenWorldLocationsAndActors(world, npcs);
  if (npcs.filter((n) => n.location_state.is_present).length === 0) {
    await extractPresentNpcsFromSceneWithLLM(
      world,
      npcs,
      chatHistory.at(-1)?.assistant_prose || world.first_message || ""
    );
  }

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

  // Ensure off-screen locations exist and rotate/evolve dynamically every turn
  ensureOffscreenWorldLocationsAndActors(world, npcs);

  // Dynamically introduce a new autonomous off-screen location & actor as the story progresses so locations are never static!
  const dynamicExpansionPool = world.name.toLowerCase().includes("wizarding") || world.description.toLowerCase().includes("potter")
    ? [
        {
          location: "Wiltshire — Malfoy Manor Drawing Room",
          name: "Lucius Malfoy",
          age: 37,
          gender: "male",
          ethnicity: "white British",
          faceclaim: "Jason Isaacs",
          height_build: "tall, aristocratic, slender and upright build",
          hair: "long, silky platinum-blonde hair falling past his shoulders",
          eyes: "cold, calculating pale-grey eyes",
          facial_features: "high patrician cheekbones, pointed chin, haughty curl of the upper lip",
          distinguishing_marks: "faded Dark Mark on left forearm",
          garments: [
            "tailored black velvet wizard frock coat with silver serpent clasps (size L, structured fit, velvet)",
            "emerald-green silk cravat over high-collared black dress shirt (size L, fitted)",
          ],
          accessories: ["elm-wood wand concealed inside a silver snake-headed walking stick"],
          bio: "Influential pure-blood patriarch and Hogwarts school governor monitoring Caroline Potter's return to the wizarding world.",
          voice: "Smooth, drawling, icy aristocratic baritone",
          agenda: "Leverage the Hogwarts Board of Governors and discover how much power Caroline Potter truly possesses.",
        },
        {
          location: "Diagon Alley — Ollivanders Wand Shop",
          name: "Garrick Ollivander",
          age: 82,
          gender: "male",
          ethnicity: "white British",
          faceclaim: "John Hurt",
          height_build: "slender, slightly stooped elderly frame",
          hair: "wispy, unruly white hair",
          eyes: "large, pale, moon-like silvery eyes that seem to see right through a person",
          facial_features: "deeply creased brow, gentle yet eerie unblinking expression, long slender fingers",
          distinguishing_marks: "fine wand-wood sawdust dusting his knuckles",
          garments: [
            "dusty sage-green wool shopkeeper's coat over a buttoned waistcoat (size M, worn tailored fit, fine wool)",
            "cream linen shirt with rolled sleeves",
          ],
          accessories: ["silver measuring tape that measures on its own", "narrow purple wand box containing an eleven-inch holly wand with a phoenix feather core"],
          bio: "Master wandmaker of Diagon Alley who remembers every wand he has ever sold—including the twin phoenix-feather wands.",
          voice: "Soft, hushed, reverent whisper ('Curious... very curious...')",
          agenda: "Prepare the holly-and-phoenix-feather wand for Caroline Potter's imminent arrival in Diagon Alley.",
        },
        {
          location: "Ministry of Magic — Auror Headquarters (Level 2)",
          name: "Amelia Bones",
          age: 47,
          gender: "female",
          ethnicity: "white British",
          faceclaim: "Sian Thomas",
          height_build: "tall, broad-shouldered, commanding posture",
          hair: "short, iron-grey hair cut in a neat bob",
          eyes: "stern, incorruptible dark-brown eyes behind a brass monocle",
          facial_features: "square jaw, firm mouth, authoritative brow",
          distinguishing_marks: "brass monocle over left eye",
          garments: [
            "heavy burgundy-red Ministry of Magic Department of Magical Law Enforcement robes (size M, structured fit, wool)",
          ],
          accessories: ["brass monocle", "sealed parchment file on magical disturbances in the Muggle world"],
          bio: "Head of the Department of Magical Law Enforcement, known throughout Britain for her fairness and iron resolve.",
          voice: "Booming, clipped, authoritative cadence",
          agenda: "Investigate unauthorized nocturnal magic traces over the Bristol Channel and keep Ministry factions in check.",
        },
        {
          location: "Knockturn Alley — Borgin and Burkes",
          name: "Caractacus Burke",
          age: 64,
          gender: "male",
          ethnicity: "white British",
          faceclaim: "Edward Tudor-Pole",
          height_build: "stooped, wiry, vulture-like build",
          hair: "greasy, thinning grey hair",
          eyes: "beady, avaricious dark eyes",
          facial_features: "hooked nose, yellowed smile, weathered gaunt cheeks",
          distinguishing_marks: "soot-stained cuffs",
          garments: [
            "threadbare black wool shop coat with tarnished brass buttons (size M, loose fit)",
          ],
          accessories: ["magnifying loupe", "glass case holding a cursed opal necklace"],
          bio: "Co-owner of Borgin and Burkes in Knockturn Alley, dealing in dark and unusual magical artifacts.",
          voice: "Oily, wheedling whisper",
          agenda: "Acquire rare dark artifacts from nervous pure-blood families before Ministry raids tighten.",
        },
      ]
    : [];

  if (dynamicExpansionPool.length > 0) {
    const nextExpansion = dynamicExpansionPool.find(
      (cand) => !npcs.some((n) => n.name.toLowerCase() === cand.name.toLowerCase())
    );
    if (nextExpansion) {
      const spawnedDyn: NPCCard = {
        id: `npc_${nextExpansion.name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
        name: nextExpansion.name,
        age: nextExpansion.age,
        gender: nextExpansion.gender,
        ethnicity: nextExpansion.ethnicity,
        faceclaim: nextExpansion.faceclaim,
        is_minor: false,
        physical: {
          height_build: nextExpansion.height_build,
          hair: nextExpansion.hair,
          eyes: nextExpansion.eyes,
          facial_features: nextExpansion.facial_features,
          distinguishing_marks: nextExpansion.distinguishing_marks,
        },
        visual_state: {
          garments: [...nextExpansion.garments],
          accessories: [...nextExpansion.accessories],
          current_position: `at ${nextExpansion.location}`,
        },
        psychology: {
          bio: nextExpansion.bio,
          personality: "Autonomous, calculating, driven by personal agenda",
          voice_and_tics: nextExpansion.voice,
          likes: [],
          dislikes: [],
          fears: [],
          private_agenda: nextExpansion.agenda,
          agenda_progress_steps: [],
        },
        location_state: {
          current_location: nextExpansion.location,
          is_present: false,
          current_activity: nextExpansion.agenda,
        },
        unconsolidated_event_ids: [],
        memories: [],
        diary_entries: [],
        core_memory_summary: [],
      };
      spawnedDyn.voice_config = resolveNpcVoiceConfig(spawnedDyn);
      npcs.push(spawnedDyn);
      wfLog("OFFSCREEN-DYNAMIC", "info", `Dynamically spawned new off-screen location "${nextExpansion.location}" with ${nextExpansion.name}`);
    }
  }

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
  // Sort so newly spawned locations (0 events) or least recently simulated locations go first!
  allOffscreenEntries.sort(([locA], [locB]) => {
    const lastA = [...events].reverse().find((e) => e.scope === "offscreen" && e.location === locA)?.id ?? 0;
    const lastB = [...events].reverse().find((e) => e.scope === "offscreen" && e.location === locB)?.id ?? 0;
    return lastA - lastB;
  });
  const activeOffscreenLocations = allOffscreenEntries.slice(0, 4);

  let assistantProse = "";
  let extractedOnscreenSummary = "";
  let extractedWitnessIds: string[] | null = null;
  let extractedOffscreenByLocation: Array<{ location: string; event_summary: string; ripple_effect?: string; npc_ids?: string[]; moved_to_location?: string }> = [];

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
      // Strip any accidental <details> or markdown meta-blocks if the model emitted them
      assistantProse = rawChat
        .replace(/<details[\s\S]*?<\/details>/gi, "")
        .replace(/^\s*---\s*$/gm, "")
        .trim();
    } catch (chatErr) {
      wfLog("TURN-ERROR", "error", `Narrator LLM failed on Turn #${nextTurnId}: ${(chatErr as Error).message}`);
      throw chatErr;
    }

    // Live Post-Turn Visual + Variable + Multi-Location Off-Screen Simulator Pass
    try {
      const stateUpdateRaw = await callLlmResilient({
        config: providerSettings.utilityAgent,
        jsonMode: true,
        label: `Turn #${nextTurnId} Post-Turn State, NPC & Off-Screen Agent`,
        messages: [
          {
            role: "system",
            content: `You are the combined Post-Turn Variable Updater, Visual State Tracker, Scene NPC Extractor, and Dynamic Multi-Location Off-Screen World Simulator Agent.
Given the current World State, Player Action, Narrator Prose, and Off-Screen Locations, return a JSON object:
{
  "elapsed_minutes": number (realistic minutes elapsed in this turn: 1-3 for quick dialogue/reaction, 4-8 for moving rooms, 15-30 for meals),
  "protagonist_age": number (current age of the protagonist — increment if their birthday/midnight passed or years elapsed!),
  "micro_location": string (current specific room/spot),
  "weather": string (current atmosphere, lighting, and weather),
  "protagonist_garments": string[] (full list of garments currently worn by the protagonist; each item MUST include explicit size, make/brand, colour, pattern, and fabric),
  "protagonist_accessories": string[] (accessories/items currently worn or held by the protagonist with explicit colour),
  "custom_variables": object (updated key/value pairs for tracked custom variables),
  "onscreen_event_summary": string (2-sentence factual narrative summary of what actually happened in this turn in the protagonist's scene),
  "witnessed_by_npc_ids": string[] (IDs of present NPCs who actually perceived the observable events in the room),
  "offscreen_location_events": [
    {
      "location": string (exact off-screen location name — OR a brand-new lore-accurate location if the NPC moved!),
      "npc_ids": string[] (IDs of the off-screen NPCs at that location),
      "moved_to_location": string (OPTIONAL: if an off-screen NPC traveled to a new location to advance their agenda, specify their new location name here!),
      "event_summary": string (RICH 3-4 SENTENCE MINI-SCENE [60-100 words] at that off-screen location: include concrete physical sensory action, at least one line of in-character spoken dialogue or muttered monologue in quotes "...", and a tangible ripple/consequence on the world! CRITICAL: Zero omniscience and zero omnipresence! Off-screen NPCs DO NOT know what just happened inside the protagonist's room!),
      "ripple_effect": string (1-sentence concrete ripple/consequence this off-screen beat sets in motion for the wider world)
    }
  ],
  "new_npcs": [
    {
      "name": string (Scan narrator_prose for ANY character in the scene or world who is NOT yet in already_known_npc_names — e.g. Rubeus Hagrid, Vernon Dursley, or any newly introduced character or new off-screen faction actor!),
      "age": number,
      "gender": "male" | "female",
      "ethnicity": string (concrete skin tone / ethnicity),
      "faceclaim": string (mandatory real actor/actress name),
      "height_build": string (CONCRETE qualitative height and build — NEVER write "distinctive build" or "average build"),
      "hair": string (CONCRETE color, length, texture, and style — NEVER write "natural styled hair"),
      "eyes": string (CONCRETE eye color and shape),
      "facial_features": string (CONCRETE facial anatomy: nose shape, cheekbones, jawline, lips, brow — NEVER write "distinctive features"),
      "distinguishing_marks": string,
      "garments": string[] (explicit size, make/brand, colour, pattern, fabric for every piece),
      "accessories": string[],
      "current_position": string,
      "bio": string,
      "personality": string,
      "voice_and_tics": string,
      "private_agenda": string,
      "is_present": boolean (true if physically in the protagonist's current room/scene; false if operating at a new off-screen location!),
      "current_location": string
    }
  ]
}`,
          },
          {
            role: "user",
            content: JSON.stringify({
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
              })),
              offscreen_locations: activeOffscreenLocations.map(([loc, actors]) => ({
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
          const alreadyExists = npcs.some(
            (n) => n.name.toLowerCase() === String(rawNpc.name).toLowerCase()
          );
          if (!alreadyExists) {
            const npcAge = Number(rawNpc.age || 30);
            const npcMinor = npcAge < 18;
            const isPres = rawNpc.is_present !== false;
            const spawned: NPCCard = {
              id: `npc_${String(rawNpc.name).toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
              name: String(rawNpc.name),
              age: npcAge,
              gender: String(rawNpc.gender || "male"),
              ethnicity: String(rawNpc.ethnicity || "European"),
              faceclaim: enforceFaceclaimLock(
                String(rawNpc.faceclaim || "Richard Armitage"),
                "Richard Armitage",
                npcMinor
              ),
              is_minor: npcMinor,
              physical: {
                height_build: String(rawNpc.height_build || "tall, lean and poised build"),
                hair: String(rawNpc.hair || "shoulder-length wavy dark-chestnut hair"),
                eyes: String(rawNpc.eyes || "expressive dark-brown eyes"),
                facial_features: String(
                  rawNpc.facial_features || "sharp cheekbones, expressive brow, defined jawline"
                ),
                distinguishing_marks: String(rawNpc.distinguishing_marks || "none"),
              },
              visual_state: {
                garments: enforceGarmentListSpecificity(
                  Array.isArray(rawNpc.garments) ? rawNpc.garments.map(String) : [],
                  ["dark-grey wool coat (size L, regular fit, solid)"]
                ),
                accessories: Array.isArray(rawNpc.accessories) ? rawNpc.accessories.map(String) : [],
                current_position: String(rawNpc.current_position || "in the scene"),
              },
              psychology: {
                bio: String(rawNpc.bio || `Encountered at ${world.tracked_variables.micro_location}.`),
                personality: String(rawNpc.personality || "Observant"),
                voice_and_tics: String(rawNpc.voice_and_tics || "Natural cadence"),
                likes: [],
                dislikes: [],
                fears: [],
                private_agenda: String(rawNpc.private_agenda || "Respond to the current situation."),
              },
              location_state: {
                current_location: String(rawNpc.current_location || world.tracked_variables.micro_location),
                is_present: isPres,
                current_activity: "In the scene",
              },
              unconsolidated_event_ids: [],
              memories: [],
              diary_entries: [],
              core_memory_summary: [],
            };
            spawned.voice_config = resolveNpcVoiceConfig(spawned);
            npcs.push(spawned);
            if (isPres) presentNpcs.push(spawned);
            else offscreenNpcs.push(spawned);
            newlySpawnedNpc = spawned;
          }
        }
      }
    } catch (err) {
      console.error("Post-turn state extraction error:", err);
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

  // 5. Extract On-Screen Turn Summary Event + Sequential Causal Off-Screen NPC Events
  let nextEventId = (events.at(-1)?.id ?? 120) + 1;
  const newEvents: WorldEvent[] = [];

  const validWitnessIds =
    extractedWitnessIds && extractedWitnessIds.length > 0
      ? presentNpcs.filter((n) => extractedWitnessIds!.includes(n.id)).map((n) => n.id)
      : presentNpcs.map((n) => n.id);

  // On-screen event: MUST be a true summary of the turn (not a raw echo of userInput!)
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

  // Multi-Location Off-Screen Simulation (4–5 Distinct Off-Screen Locations Per Turn — Strictly Anti-Omniscient!)
  const offscreenBeatsText: string[] = [];
  for (const [locName, actorsAtLoc] of activeOffscreenLocations) {
    const primaryActor = actorsAtLoc[0];
    if (!primaryActor) continue;

    const lastLocEvent = [...events]
      .reverse()
      .find(
        (e) =>
          e.scope === "offscreen" &&
          (e.location === locName || e.present_npcs.includes(primaryActor.id))
      );

    const matchedLlmLoc = extractedOffscreenByLocation.find(
      (item) =>
        item &&
        typeof item.event_summary === "string" &&
        item.event_summary.trim() &&
        (String(item.location || "").toLowerCase() === locName.toLowerCase() ||
          (Array.isArray(item.npc_ids) && item.npc_ids.includes(primaryActor.id)))
    );

    const offscreenEventContent = matchedLlmLoc
      ? matchedLlmLoc.event_summary.trim() +
        ((matchedLlmLoc as { ripple_effect?: string }).ripple_effect
          ? ` [🌊 World Ripple: ${(matchedLlmLoc as { ripple_effect?: string }).ripple_effect}]`
          : "")
      : `At ${locName}, ${primaryActor.name} (${primaryActor.visual_state.garments[0] || "attire"}) moved deliberately across the chamber while pursuing their agenda (${primaryActor.psychology.private_agenda}). "${
          primaryActor.name.includes("Quirrell")
            ? "T-the wards around Vault 713 cannot hold forever... I m-must have the timing ready before the Headmaster suspects,"
            : primaryActor.name.includes("Snape")
              ? "If Quirrell thinks his nocturnal prowling goes unnoticed in my castle, he is sorely mistaken,"
              : primaryActor.name.includes("McGonagall")
                ? "Hagrid had better have reached that rock by now; Lily and James's daughter has waited eleven years for this letter,"
                : primaryActor.name.includes("Griphook")
                  ? "Double the guard along the lower cart-tracks to Vault 713—no wand-carrier passes without a goblin key,"
                  : "Every piece on the board is moving into position tonight,"
        }" ${primaryActor.name} murmured under their breath, setting a new precaution into motion. [🌊 World Ripple: Security and preparations at ${locName} tighten by another notch.]`;

    const effectiveLocName =
      matchedLlmLoc && typeof matchedLlmLoc.moved_to_location === "string" && matchedLlmLoc.moved_to_location.trim()
        ? matchedLlmLoc.moved_to_location.trim()
        : locName;

    const stepNum = (primaryActor.psychology.agenda_progress_steps?.length ?? 0) + 1;
    const newStepText = `Step ${stepNum} (${timeStep.datetime}): ${offscreenEventContent}`;
    for (const actor of actorsAtLoc) {
      actor.psychology.agenda_progress_steps = [
        ...(actor.psychology.agenda_progress_steps ?? []),
        newStepText,
      ];
      actor.location_state.current_location = effectiveLocName;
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
      location: effectiveLocName,
      ingame_date: world.tracked_variables.ingame_datetime,
    };
    newEvents.push(offscreenEv);
    offscreenBeatsText.push(
      `📍 ${effectiveLocName} (${actorsAtLoc.map((a) => a.name).join(", ")}${
        lastLocEvent ? ` · Chain #${lastLocEvent.id}` : ""
      }): ${offscreenEventContent}`
    );
    wfLog("OFFSCREEN-SIM", "info", `Simulated off-screen beat #${offscreenEv.id} at "${effectiveLocName}" (${actorsAtLoc.map((a) => a.name).join(", ")})`);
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
      ensureOffscreenWorldLocationsAndActors(newSess.world, newSess.npcs);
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
      let initialAge = Number(
        body.protagonist_age ??
          (body.custom_variables as Record<string, unknown>)?.protagonist_age ??
          18
      );
      let garmentsInput = Array.isArray(body.garments)
        ? body.garments.map(String).filter(Boolean)
        : [];
      let accessoriesInput = Array.isArray(body.accessories)
        ? body.accessories.map(String).filter(Boolean)
        : [];
      let extractedSeedNpcs: NPCCard[] = Array.isArray(body.seed_npcs)
        ? (body.seed_npcs as NPCCard[])
        : [];

      // If no explicit garments/seed_npcs were passed, extract initial Age, Garments, Accessories, and Opening NPCs dynamically from the World Description + First Message!
      if (
        providerSettings.useLiveLLM &&
        providerSettings.utilityAgent.apiKey &&
        (garmentsInput.length === 0 || extractedSeedNpcs.length === 0) &&
        (body.first_message || body.description)
      ) {
        try {
          const initExtractRaw = await callLLM({
            config: providerSettings.utilityAgent,
            jsonMode: true,
            messages: [
              {
                role: "system",
                content: `You are the Opening Scene State & Visual Extractor Agent.
Read the World Description, Rules, and Opening First Message, and extract the starting dynamic variables and visual state into JSON:
{
  "protagonist_age": number (inferred starting age of the protagonist from the text, e.g. 11 if turning eleven),
  "protagonist_garments": string[] (situational clothes worn by the protagonist in the opening scene with explicit colour, size/fit, and fabric — NEVER use generic defaults unrelated to the scene),
  "protagonist_accessories": string[] (any blanket, glasses, or item held/worn by the protagonist in the opening scene),
  "present_npcs": [
    {
      "name": string,
      "age": number,
      "gender": "male" | "female",
      "ethnicity": string,
      "faceclaim": string (real actor/actress name),
      "height_build": string,
      "hair": string,
      "eyes": string,
      "garments": string[] (explicit colour, size/fit, fabric),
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
                  world_name: body.name,
                  description: body.description,
                  world_rules: body.world_rules,
                  protagonist_name: body.protagonist_name,
                  first_message: body.first_message,
                }),
              },
            ],
          });
          const initParsed = JSON.parse(initExtractRaw || "{}");
          if (typeof initParsed.protagonist_age === "number" && initParsed.protagonist_age > 0) {
            initialAge = initParsed.protagonist_age;
          }
          if (garmentsInput.length === 0 && Array.isArray(initParsed.protagonist_garments)) {
            garmentsInput = initParsed.protagonist_garments.map(String).filter(Boolean);
          }
          if (accessoriesInput.length === 0 && Array.isArray(initParsed.protagonist_accessories)) {
            accessoriesInput = initParsed.protagonist_accessories.map(String).filter(Boolean);
          }
          if (extractedSeedNpcs.length === 0 && Array.isArray(initParsed.present_npcs)) {
            extractedSeedNpcs = initParsed.present_npcs.map((rawNpc: Record<string, unknown>) => {
              const npcAge = Number(rawNpc.age || 30);
              const npcMinor = npcAge < 18;
              return {
                id: `npc_${String(rawNpc.name || "npc").toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
                name: String(rawNpc.name || "NPC"),
                age: npcAge,
                gender: String(rawNpc.gender || "male"),
                ethnicity: String(rawNpc.ethnicity || "European"),
                faceclaim: enforceFaceclaimLock(
                  String(rawNpc.faceclaim || "Richard Armitage"),
                  "Richard Armitage",
                  npcMinor
                ),
                is_minor: npcMinor,
                physical: {
                  height_build: String(rawNpc.height_build || "tall, lean and poised build"),
                  hair: String(rawNpc.hair || "shoulder-length wavy dark-chestnut hair"),
                  eyes: String(rawNpc.eyes || "expressive dark-brown eyes"),
                  facial_features: String(
                    rawNpc.facial_features || "sharp cheekbones, expressive brow, defined jawline"
                  ),
                  distinguishing_marks: String(rawNpc.distinguishing_marks || "none"),
                },
                visual_state: {
                  garments: enforceGarmentListSpecificity(
                    Array.isArray(rawNpc.garments) ? rawNpc.garments.map(String) : [],
                    ["dark-grey wool coat (size L, regular fit, solid)"]
                  ),
                  accessories: Array.isArray(rawNpc.accessories)
                    ? rawNpc.accessories.map(String)
                    : [],
                  current_position: String(rawNpc.current_position || "in the opening scene"),
                },
                psychology: {
                  bio: String(rawNpc.bio || "Present in the opening scene."),
                  personality: String(rawNpc.personality || "Observant"),
                  voice_and_tics: String(rawNpc.voice_and_tics || "Natural cadence"),
                  likes: [],
                  dislikes: [],
                  fears: [],
                  private_agenda: String(
                    rawNpc.private_agenda || "Act according to character motivations."
                  ),
                },
                location_state: {
                  current_location: String(body.micro_location || "Starting Scene"),
                  is_present: true,
                  current_activity: String(rawNpc.current_position || "In the opening scene"),
                },
                unconsolidated_event_ids: [],
                memories: [],
              };
            });
          }
        } catch (err) {
          console.error("Opening scene LLM extraction error:", err);
        }
      }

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
          pov_anchor: String(body.pov_anchor || body.protagonist_name || "the protagonist"),
          description: String(body.protagonist_description || ""),
          personality: String(body.protagonist_personality || ""),
          age: initialAge,
          gender: String(body.protagonist_gender || "female"),
          ethnicity: String(body.protagonist_ethnicity || "European"),
          faceclaim: enforceFaceclaimLock(
            String(body.protagonist_faceclaim || "Abigail Cowen"),
            "Abigail Cowen",
            isMinor
          ),
          height_build: String(body.height_build || "slim build"),
          hair: String(body.hair || "long auburn hair"),
          eyes: String(body.eyes || "green eyes"),
          distinguishing_marks: String(body.distinguishing_marks || "none"),
          garments:
            garmentsInput.length > 0
              ? enforceGarmentListSpecificity(garmentsInput, garmentsInput)
              : ["simple grey cotton sleepwear shirt (worn fit, cotton, solid)"],
          accessories:
            accessoriesInput.length > 0
              ? enforceGarmentListSpecificity(accessoriesInput, accessoriesInput)
              : [],
          unconsolidated_event_ids: [],
          memories: [],
          diary_entries: [],
        },
        tracked_variables: {
          ingame_datetime: String(body.ingame_datetime || "31-07-1991, 23:55"),
          day_of_week: String(body.day_of_week || "Wednesday"),
          time_mode: "live",
          macro_location: String(body.macro_location || "Macro Location"),
          micro_location: String(body.micro_location || "Starting Scene"),
          weather: String(body.weather || "Clear sky"),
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
        seed_npcs: extractedSeedNpcs,
        lorebooks: attachedBooks,
        first_message: String(
          body.first_message ||
            "The simulation begins. The world around you is alive and waiting for your first move."
        ),
      };
      worldCardsLibrary.set(id, structuredClone(newCard));
      sessions.set(id, initSession(newCard, Boolean(body.startImmediately ?? false)));
      activeWorldId = id;
      saveUserStoreToDisk();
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

    if (req.method === "POST" && url.pathname === "/api/providers/update") {
      const body = await readBody(req);
      if (typeof body.useLiveLLM === "boolean") providerSettings.useLiveLLM = body.useLiveLLM;
      if (typeof body.imageProviderType === "string") {
        providerSettings.imageProviderType = body.imageProviderType as typeof providerSettings.imageProviderType;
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
          apiKey:
            incomingKey ||
            (nextProv === "nanogpt"
              ? providerSettings.nanoGptApiKey || discoveredNanoGptKey
              : providerSettings.openRouterApiKey || discoveredApiKey),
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

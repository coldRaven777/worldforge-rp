import type { ChatTurn, NPCCard, NPCMemory, ProtagonistSheet, WorldCard, WorldEvent } from "../types/index.ts";
import { evaluateLorebooksForTurn } from "./lorebook-engine.ts";
import { rankNpcMemoriesHybrid } from "./vector-memory.ts";

export interface PromptStackConfig {
  systemPromptTemplate: string;
  postHistoryPromptTemplate: string;
  macroStorySummary?: string;
  activeThreadsLedger?: string[];
  authorsNote?: string;
  authorsNoteDepth?: number;
  maxRecentTurns?: number;
  currentUserInput?: string;
}

/**
 * Compiles the canonical single-line Visual Lock string for a character
 * (enforcing mandatory faceclaim, explicit garment colours/makes/fits, and accessories).
 */
export function formatCharacterVisualLine(
  char: ProtagonistSheet | NPCCard,
  positionOverride?: string
): string {
  const isNpc = "physical" in char;
  const rawHeightBuild = isNpc ? char.physical.height_build : char.height_build;
  const hbParts = rawHeightBuild.split(",").map((s) => s.trim()).filter(Boolean);
  const qualHeight = hbParts[0] || "average height";
  const qualWeight = hbParts.slice(1).join(", ") || rawHeightBuild || "average build";
  const hair = isNpc ? char.physical.hair : char.hair;
  const eyes = isNpc ? char.physical.eyes : char.eyes;
  const facialFeatures = isNpc && char.physical.facial_features ? `${char.physical.facial_features}, ${eyes}` : eyes;
  const marks = isNpc ? char.physical.distinguishing_marks : char.distinguishing_marks;
  const skinColor = char.ethnicity || "fair skin";
  const garments = (isNpc ? char.visual_state.garments : char.garments).join("; ") || "none";
  const accessories = (isNpc ? char.visual_state.accessories : char.accessories).join("; ") || "none";
  const position =
    positionOverride ?? (isNpc ? char.visual_state.current_position : "protagonist anchor");

  return `${char.name}, portrayed by ${char.faceclaim}, face: ${char.faceclaim}, ${char.age} years old, ${char.gender}, skin color: ${skinColor}, facial features: ${facialFeatures}${marks && marks !== "none" ? ` (${marks})` : ""}, height: ${qualHeight}, weight: ${qualWeight}, hair: ${hair} — clothes: ${garments} — accessories: ${accessories} — position: ${position}.`;
}

/**
 * Selects strictly the Top 5–7 relevant private memories for a specific present NPC
 * using Hybrid Vector Cosine Similarity + Okapi BM25 + Tag + Recency ranking
 * (Knowledge-segregated: NPCs never see other NPCs' private memories, and recall works at Turn 10,000+).
 */
export function selectRelevantNpcMemories(
  npc: NPCCard,
  queryTags: string[],
  maxMemories = 6,
  queryContextText = ""
): NPCMemory[] {
  if (!npc.memories.length) return [];
  const ranked = rankNpcMemoriesHybrid({
    memories: npc.memories,
    queryText: `${queryContextText} ${queryTags.join(" ")}`.trim(),
    queryTags,
    minInjected: 5,
    maxInjected: Math.max(5, Math.min(7, maxMemories)),
  });
  return ranked
    .filter((r) => r.isInjected)
    .sort((a, b) => a.memory.id - b.memory.id)
    .map((r) => r.memory);
}

/**
 * Deterministic 9-Slot Context Compiler ordered from Static (KV-Cached) -> Dynamic -> Critical.
 */
export function buildPromptStack(params: {
  world: WorldCard;
  npcs: NPCCard[];
  recentEvents: WorldEvent[];
  chatHistory: ChatTurn[];
  memoryQueryTags: string[];
  config: PromptStackConfig;
}) {
  const { world, npcs, recentEvents, chatHistory, memoryQueryTags, config } = params;
  const presentNpcs = npcs.filter((n) => n.location_state.is_present);
  const offscreenNpcs = npcs.filter((n) => !n.location_state.is_present);

  // [1] SYSTEM PROMPT (Static)
  const slot1System = config.systemPromptTemplate
    .replaceAll("{{protagonist.name}}", world.protagonist.name)
    .replaceAll("{{protagonist.pov_anchor}}", world.protagonist.pov_anchor);

  // Evaluate attached SillyTavern-compatible Lorebooks (World Info)
  const lorebookEval = evaluateLorebooksForTurn({
    lorebooks: world.lorebooks ?? [],
    recentMessages: chatHistory.slice(-6).flatMap((t) => [t.user_input, t.assistant_prose]),
    currentInput: config.currentUserInput ?? "",
    currentTurnCount: chatHistory.length + 1,
  });

  // [2] WORLD CARD DEFINITION + LOREBOOK (Static/Triggered)
  const gateTier = world.knowledge_gates?.current_tier;
  const unlockedLore =
    gateTier && world.knowledge_gates?.tiers[String(gateTier)]
      ? `\n### Active Knowledge Gate (Tier ${gateTier})\nUnlocked Lore: ${world.knowledge_gates.tiers[String(gateTier)].join(", ")}`
      : "";

  const loreBefore = lorebookEval.beforeCharBlock
    ? `\n### 📖 World Info (Before Char Defs)\n${lorebookEval.beforeCharBlock}\n`
    : "";
  const loreAfter = lorebookEval.afterCharBlock
    ? `\n### 📖 Triggered Lorebook Entries\n${lorebookEval.afterCharBlock}`
    : "";

  const queryContextText = [
    config.currentUserInput ?? "",
    world.tracked_variables.micro_location,
    ...chatHistory.slice(-2).flatMap((t) => [t.user_input, t.assistant_prose]),
  ]
    .filter(Boolean)
    .join(" ");

  const protagDescLine = world.protagonist.description
    ? `\n- **Description / Backstory**: ${world.protagonist.description}`
    : "";
  const protagPersLine = world.protagonist.personality
    ? `\n- **Personality & Demeanor**: ${world.protagonist.personality}`
    : "";
  const protagAllMems = world.protagonist.memories || [];
  const protagRankedMems = protagAllMems.length
    ? rankNpcMemoriesHybrid({
        memories: protagAllMems,
        queryText: `${queryContextText} ${memoryQueryTags.join(" ")}`.trim(),
        queryTags: memoryQueryTags,
        minInjected: 5,
        maxInjected: 7,
      })
        .filter((r) => r.isInjected)
        .map((r) => r.memory)
    : [];
  const protagMemBlock = protagRankedMems.length
    ? `\n- **Protagonist Episodic Memories (${protagRankedMems.length}/${protagAllMems.length} retrieved via Hybrid Vector + BM25 for Long-Horizon Continuity)**:\n` +
      protagRankedMems.map((m) => `  - [${m.datetime}] "${m.content}" (tags: ${m.tags.join(", ")})`).join("\n")
    : "";
  const protagLatestDiary = (world.protagonist.diary_entries || []).at(-1);
  const protagDiaryLine = protagLatestDiary
    ? `\n- **Latest Protagonist Journal Entry (${protagLatestDiary.ingame_date})**: "${protagLatestDiary.content}"`
    : "";

  const slot2World = `# 🌍 World Card: ${world.name}\n${loreBefore}${world.description}\n\n## World Rules\n${world.world_rules}${unlockedLore}\n\n## Protagonist Base Identity (${world.protagonist.name})\n- **Name**: ${world.protagonist.name} ("${world.protagonist.pov_anchor}")\n- **Faceclaim**: ${world.protagonist.faceclaim}${protagDescLine}${protagPersLine}${protagDiaryLine}${protagMemBlock}${loreAfter}`;

  // [3] LAYERED STORY SUMMARY (Semi-Static, Protagonist-Scoped)
  const slot3Summary =
    config.macroStorySummary || config.activeThreadsLedger?.length
      ? `# 📚 Story Summary & Active Threads (Protagonist-Scoped)\n${config.macroStorySummary ?? "Beginning of simulation."}\n${
          config.activeThreadsLedger?.length
            ? "\n### Active Threads & Promises\n" +
              config.activeThreadsLedger.map((t) => `- ${t}`).join("\n")
            : ""
        }`
      : "";

  // [4] PRESENT NPCs INJECTION (Bio + Core Rollups + Latest Diary Reflection + Top 5–7 Hybrid-Retrieved Memories)
  const slot4PresentNpcs = presentNpcs.length
    ? `# 👥 Present NPCs in Scene (Segregated Knowledge Firewall)\n` +
      presentNpcs
        .map((npc) => {
          const coreRollup = npc.core_memory_summary?.length
            ? `- **Core Relationship & History Summary**:\n` +
              npc.core_memory_summary.map((c) => `  * ${c}`).join("\n") +
              "\n"
            : "";
          const latestDiary = npc.diary_entries?.at(-1);
          const diaryBlock = latestDiary
            ? `- **Latest Personal Diary Reflection (${latestDiary.ingame_date} — Mood: ${latestDiary.mood})**: "${latestDiary.content}"\n`
            : "";
          const memories = selectRelevantNpcMemories(npc, memoryQueryTags, 6, queryContextText);
          const memBlock = memories.length
            ? memories
                .map((m) => `  - [${m.datetime}] "${m.content}" (tags: ${m.tags.join(", ")})`)
                .join("\n")
            : "  - (No prior private memories recorded yet.)";
          return `### ${npc.name} (${npc.age}, face: ${npc.faceclaim})\n- **Bio & Personality**: ${npc.psychology.bio} ${npc.psychology.personality}\n- **Voice & Tics**: ${npc.psychology.voice_and_tics}\n- **Private Agenda**: ${npc.psychology.private_agenda}\n${coreRollup}${diaryBlock}- **Top Relevant Segregated Memories (${memories.length}/${npc.memories.length} retrieved via Hybrid Vector + BM25 — ONLY what ${npc.name} personally experienced)**:\n${memBlock}`;
        })
        .join("\n\n")
    : "# 👥 Present NPCs in Scene\n- None (Protagonist is currently alone).";

  // [5] RECENT EVENTS LOG (Events just outside the 10-turn raw window)
  const slot5RecentEvents = recentEvents.length
    ? `# 📜 Recent Events Log\n` +
      recentEvents
        .map(
          (ev) =>
            `- [Event #${ev.id} | ${ev.ingame_date} | Present: ${ev.present_npcs.join(", ")}] ${ev.content}`
        )
        .join("\n")
    : "";

  // [6] LAST 10 TURNS OF ONGOING CHAT
  const maxTurns = config.maxRecentTurns ?? 10;
  const recentChat = chatHistory.slice(-maxTurns);

  // [7] AUTHOR'S NOTE + LOREBOOK AN/DEPTH ENTRIES (Supports Depth 0 default or custom Depth N)
  const anDepth = typeof config.authorsNoteDepth === "number" ? config.authorsNoteDepth : 0;
  const cleanAuthorsNote = (config.authorsNote || "").trim();
  const anParts = [
    lorebookEval.authorsNoteTopBlock,
    cleanAuthorsNote ? `[Author's Note (Injected @ Depth ${anDepth}): ${cleanAuthorsNote}]` : "",
    lorebookEval.authorsNoteBottomBlock,
    lorebookEval.atDepthBlock,
  ].filter(Boolean);
  const slot7AuthorsNote = anParts.length
    ? `# ✍️ Author's Note & Active Depth Lore (Depth ${anDepth})\n${anParts.join("\n\n")}`
    : "";

  // [8] INJECTED LIVE STATE & VISUAL LOCK SNAPSHOT (Right above Post-History)
  const v = world.tracked_variables;
  const visualLines = [
    formatCharacterVisualLine(world.protagonist, `at ${v.micro_location}`),
    ...presentNpcs.map((n) => formatCharacterVisualLine(n)),
  ].join("\n");

  const offscreenLedger = offscreenNpcs
    .map(
      (n) =>
        `- ${n.name} — ${n.location_state.current_location} — ${n.location_state.current_activity}`
    )
    .join("\n");

  const slot8LiveState = `# 📊 Injected Live State & Visual Lock Snapshot
- **Date & Time**: ${v.ingame_datetime} (${v.day_of_week}) [Mode: ${v.time_mode.toUpperCase()}]
- **Location**: ${v.micro_location}, ${v.macro_location}
- **Weather / Atmosphere**: ${v.weather}
- **Needs & Vitals Ladders**: 🍽️ ${v.vitals.hunger} · ⚡ ${v.vitals.energy} · 🧼 ${v.vitals.hygiene} · 🚻 ${v.vitals.bladder_bowel} · 🔥 ${v.vitals.arousal} · ❤️ ${v.vitals.health}
- **Custom World Variables**: \`${JSON.stringify(v.custom)}\`
${offscreenLedger ? `\n### Off-Screen NPC Location Ledger\n${offscreenLedger}\n` : ""}
### 🎨 Active 3D Scene & Character Visual Lock (Single Source of Truth)
${visualLines}`;

  // [9] POST-HISTORY INSTRUCTIONS
  const slot9PostHistory = config.postHistoryPromptTemplate
    .replaceAll("{{protagonist.name}}", world.protagonist.name)
    .replaceAll("{{protagonist.pov_anchor}}", world.protagonist.pov_anchor);

  const includeAnInDynamicTop = anDepth < 0 && Boolean(slot7AuthorsNote);
  const includeAnAtDepthZero = anDepth === 0 && Boolean(slot7AuthorsNote);

  return {
    cachedStaticPrefix: [slot1System, slot2World, slot3Summary].filter(Boolean).join("\n\n---\n\n"),
    dynamicContext: [
      slot4PresentNpcs,
      slot5RecentEvents,
      includeAnInDynamicTop ? slot7AuthorsNote : "",
    ]
      .filter(Boolean)
      .join("\n\n---\n\n"),
    recentChatTurns: recentChat,
    authorsNoteBlock: slot7AuthorsNote,
    authorsNoteDepth: anDepth,
    postHistoryContext: [
      includeAnAtDepthZero ? slot7AuthorsNote : "",
      slot8LiveState,
      slot9PostHistory,
    ]
      .filter(Boolean)
      .join("\n\n---\n\n"),
    activatedLorebookEntries: lorebookEval.activated,
  };
}

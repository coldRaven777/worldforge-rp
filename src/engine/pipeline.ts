import type { ChatTurn, NPCCard, WorldCard, WorldEvent } from "../types/index.ts";
import { processEventsAndConsolidateMemories } from "./memory-engine.ts";
import { buildPromptStack, type PromptStackConfig } from "./prompt-builder.ts";
import { type ImageProviderConfig, generateSceneImage } from "../providers/image.ts";
import { type LLMProviderConfig, callLLM } from "../providers/llm.ts";

export interface AgentModelRouting {
  chatAgent: LLMProviderConfig;
  inputRouterAgent: LLMProviderConfig;
  npcKeeperAgent: LLMProviderConfig;
  visualAgent: LLMProviderConfig;
  variableEventAgent: LLMProviderConfig;
  memorySynthesizerAgent: LLMProviderConfig;
  imageProvider?: ImageProviderConfig;
}

/**
 * Full Turn Orchestrator implementing:
 * - Input Pass 1: Intent, Spatial, Clothing & Memory Tag Extractor
 * - Input Pass 2: NPC Keeper (Presence routing, on-the-fly NPC CRUD, segregated memory retrieval)
 * - Input Pass 3: 9-Slot Prompt Stack Compiler -> Dispatch to Chat Agent
 * - Output Pass 1: Chat Agent response
 * - Output Pass 2 (Parallel): Visual Agent (3D Scene + Character Visual Lock + txt2img dispatch)
 * - Output Pass 3 (Parallel): Variable/Clock/Vitals Updater + Atomic Event Extractor + 2-Event NPC Memory Synthesizer
 */
export async function executeRoleplayTurn(params: {
  userInput: string;
  world: WorldCard;
  npcs: NPCCard[];
  allEvents: WorldEvent[];
  chatHistory: ChatTurn[];
  promptConfig: PromptStackConfig;
  agentPrompts: {
    inputRouter: string;
    npcKeeper: string;
    visualAgent: string;
    variableEventAgent: string;
    memorySynthesizer: string;
  };
  routing: AgentModelRouting;
}) {
  const { userInput, world, npcs, allEvents, chatHistory, promptConfig, agentPrompts, routing } =
    params;

  // ============================================================================
  // INPUT PASS 1: Extract Intent, Spatial Transition, Garment Mutations & Tags
  // ============================================================================
  const inputPass1Raw = await callLLM({
    config: routing.inputRouterAgent,
    jsonMode: true,
    messages: [
      { role: "system", content: agentPrompts.inputRouter },
      {
        role: "user",
        content: JSON.stringify({
          current_location: {
            macro: world.tracked_variables.macro_location,
            micro: world.tracked_variables.micro_location,
          },
          present_npcs: npcs.filter((n) => n.location_state.is_present).map((n) => n.name),
          protagonist_garments: world.protagonist.garments,
          protagonist_accessories: world.protagonist.accessories,
          user_input: userInput,
        }),
      },
    ],
  });
  const inputAnalysis = JSON.parse(inputPass1Raw || "{}");

  if (inputAnalysis.location_transition?.changed) {
    world.tracked_variables.macro_location =
      inputAnalysis.location_transition.new_macro_location ?? world.tracked_variables.macro_location;
    world.tracked_variables.micro_location =
      inputAnalysis.location_transition.new_micro_location ?? world.tracked_variables.micro_location;
  }

  // ============================================================================
  // INPUT PASS 2: NPC Keeper (Presence Update & On-the-Fly NPC Spawning)
  // ============================================================================
  const npcPassRaw = await callLLM({
    config: routing.npcKeeperAgent,
    jsonMode: true,
    messages: [
      { role: "system", content: agentPrompts.npcKeeper },
      {
        role: "user",
        content: JSON.stringify({
          location: {
            macro: world.tracked_variables.macro_location,
            micro: world.tracked_variables.micro_location,
          },
          ingame_datetime: world.tracked_variables.ingame_datetime,
          existing_npcs: npcs.map((n) => ({
            id: n.id,
            name: n.name,
            location: n.location_state.current_location,
            is_present: n.location_state.is_present,
          })),
          input_analysis: inputAnalysis,
          user_input: userInput,
        }),
      },
    ],
  });
  const npcResolution = JSON.parse(npcPassRaw || "{}");

  if (Array.isArray(npcResolution.spawned_npcs)) {
    for (const spawned of npcResolution.spawned_npcs) {
      if (!npcs.some((n) => n.id === spawned.id)) {
        npcs.push({
          ...spawned,
          unconsolidated_event_ids: [],
          memories: [],
          location_state: {
            current_location: world.tracked_variables.micro_location,
            is_present: true,
            current_activity: "In scene",
          },
        });
      }
    }
  }

  if (Array.isArray(npcResolution.present_npc_ids)) {
    const presentSet = new Set<string>(npcResolution.present_npc_ids);
    for (const npc of npcs) {
      npc.location_state.is_present = presentSet.has(npc.id);
    }
  }

  // ============================================================================
  // INPUT PASS 3: Compile 9-Slot Prompt Stack -> Dispatch to Chat Agent
  // ============================================================================
  const compiledStack = buildPromptStack({
    world,
    npcs,
    recentEvents: allEvents.slice(-15),
    chatHistory,
    memoryQueryTags: inputAnalysis.memory_search_tags ?? [],
    config: promptConfig,
  });

  // ============================================================================
  // OUTPUT PASS 1: The Chat Agent (World Simulation & Prose)
  // ============================================================================
  const assistantProse = await callLLM({
    config: routing.chatAgent,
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

  // ============================================================================
  // OUTPUT PASSES 2 & 3 (Run in Parallel)
  // - Pass 2: Visual Agent (Atomic 3D Scene + Character Visual Lock + txt2img)
  // - Pass 3: Variable, Clock, Vitals & Atomic Event Extractor + 2-Event Memory Synthesizer
  // ============================================================================
  const [visualResultRaw, variableEventResultRaw] = await Promise.all([
    callLLM({
      config: routing.visualAgent,
      jsonMode: true,
      messages: [
        { role: "system", content: agentPrompts.visualAgent },
        {
          role: "user",
          content: JSON.stringify({
            protagonist: world.protagonist,
            present_npcs: npcs.filter((n) => n.location_state.is_present),
            location: world.tracked_variables.micro_location,
            weather: world.tracked_variables.weather,
            latest_turn_prose: assistantProse,
          }),
        },
      ],
    }),
    callLLM({
      config: routing.variableEventAgent,
      jsonMode: true,
      messages: [
        { role: "system", content: agentPrompts.variableEventAgent },
        {
          role: "user",
          content: JSON.stringify({
            previous_variables: world.tracked_variables,
            present_npcs: npcs
              .filter((n) => n.location_state.is_present)
              .map((n) => ({ id: n.id, name: n.name })),
            user_input: userInput,
            latest_turn_prose: assistantProse,
          }),
        },
      ],
    }),
  ]);

  const visualData = JSON.parse(visualResultRaw || "{}");
  const stateEventData = JSON.parse(variableEventResultRaw || "{}");

  // Update Tracked Variables
  if (stateEventData.updated_variables) {
    world.tracked_variables = {
      ...world.tracked_variables,
      ...stateEventData.updated_variables,
      vitals: {
        ...world.tracked_variables.vitals,
        ...(stateEventData.updated_variables.vitals ?? {}),
      },
      custom: {
        ...world.tracked_variables.custom,
        ...(stateEventData.updated_variables.custom_patches ?? {}),
      },
    };
  }

  // Extract Events & Consolidate NPC Memories (Every 2 Events per Present NPC)
  let nextEventId = (allEvents.at(-1)?.id ?? 100) + 1;
  const newEvents: WorldEvent[] = (stateEventData.extracted_events ?? []).map(
    (ev: Omit<WorldEvent, "id">) => ({
      ...ev,
      id: nextEventId++,
      turn_number: chatHistory.length + 1,
    })
  );
  allEvents.push(...newEvents);

  const allEventsById = new Map<number, WorldEvent>(allEvents.map((e) => [e.id, e]));
  const memoryResult = await processEventsAndConsolidateMemories({
    newEvents,
    allEventsById,
    npcs,
    nextMemoryIdStart: Date.now(),
    synthesizeMemory: async ({ npc, events, nextMemoryId }) => {
      const memRaw = await callLLM({
        config: routing.memorySynthesizerAgent,
        jsonMode: true,
        messages: [
          { role: "system", content: agentPrompts.memorySynthesizer },
          {
            role: "user",
            content: JSON.stringify({
              target_npc: {
                id: npc.id,
                name: npc.name,
                personality: npc.psychology.personality,
                private_agenda: npc.psychology.private_agenda,
              },
              source_events: events,
            }),
          },
        ],
      });
      const parsed = JSON.parse(memRaw || "{}");
      return {
        id: nextMemoryId,
        npc_id: npc.id,
        source_event_ids: [events[0].id, events[1].id],
        content: parsed.content ?? "",
        datetime: parsed.datetime ?? events[1].ingame_date,
        tags: parsed.tags ?? [],
      };
    },
  });

  // Optional async image generation via fal.ai / ComfyUI / Graydient AI
  let generatedImage: { imageUrl: string; provider: string } | undefined;
  if (routing.imageProvider && visualData.txt2img_payload?.positive_prompt) {
    generatedImage = await generateSceneImage(routing.imageProvider, {
      positivePrompt: visualData.txt2img_payload.positive_prompt,
      negativePrompt: visualData.txt2img_payload.negative_prompt,
    });
  }

  return {
    assistantProse,
    visualData,
    updatedVariables: world.tracked_variables,
    newEvents,
    generatedMemories: memoryResult.generatedMemories,
    generatedImage,
  };
}

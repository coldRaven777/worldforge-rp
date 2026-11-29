import type { ChatTurn, NPCCard, NPCDiaryEntry, WorldCard, WorldEvent } from "../types/index.ts";
import {
  generateEndOfDayNpcDiaries,
  processEventsAndConsolidateMemories,
} from "./memory-engine.ts";
import { buildPromptStack, type PromptStackConfig } from "./prompt-builder.ts";
import { sanitizeVitalsLadders } from "./validators.ts";
import { type ImageProviderConfig, generateSceneImage } from "../providers/image.ts";
import { type LLMProviderConfig, callLLM } from "../providers/llm.ts";

export type AdvanceTimePreset =
  | { type: "minutes"; minutes: number; activityHint?: string } // e.g. +15m, +60m, +180m
  | { type: "until_next_meal"; activityHint?: string }
  | { type: "until_evening"; activityHint?: string }
  | { type: "until_tomorrow_morning"; activityHint?: string }
  | { type: "montage_days"; days: number; activityHint?: string };

/**
 * Runs the Context-Isolated Sequential Off-Screen Simulator.
 *
 * ANTI-OMNISCIENCE GUARANTEE:
 * Notice that this function NEVER receives the protagonist's turn prose or private actions!
 * It only receives:
 * - Each off-screen NPC's own location, schedule, `private_agenda`, `agenda_progress_steps`
 * - That NPC's last 3 `offscreen` events (so every new off-screen event builds causally on the previous one!)
 * - `rumors_in_flight` that have explicitly reached that NPC
 */
export async function simulateSequentialOffscreenWorld(params: {
  turnId: number;
  branchId: string;
  elapsedMinutes: number;
  world: WorldCard;
  npcs: NPCCard[];
  allEvents: WorldEvent[];
  offscreenAgentPrompt: string;
  llmConfig: LLMProviderConfig;
}): Promise<{
  offscreenEvents: WorldEvent[];
  newlyArrivedNpcIds: string[];
}> {
  const {
    turnId,
    branchId,
    elapsedMinutes,
    world,
    npcs,
    allEvents,
    offscreenAgentPrompt,
    llmConfig,
  } = params;

  const offscreenNpcs = npcs.filter((n) => !n.location_state.is_present);
  if (offscreenNpcs.length === 0 || elapsedMinutes < 10) {
    return { offscreenEvents: [], newlyArrivedNpcIds: [] };
  }

  // Build per-NPC causal history (last 3 events that specific NPC participated in)
  const offscreenPayload = offscreenNpcs.map((npc) => {
    const npcPastEvents = allEvents
      .filter((ev) =>
        ev.present_npcs.some(
          (p) =>
            p.toLowerCase() === npc.id.toLowerCase() ||
            p.toLowerCase() === npc.name.toLowerCase()
        )
      )
      .slice(-3);

    const knownRumors = (world.tracked_variables.rumors_in_flight ?? []).filter((r) =>
      r.known_by_npc_ids.includes(npc.id)
    );

    return {
      npc_id: npc.id,
      name: npc.name,
      current_location: npc.location_state.current_location,
      current_activity: npc.location_state.current_activity,
      in_transit: npc.location_state.in_transit ?? null,
      schedule: npc.location_state.schedule ?? {},
      private_agenda: npc.psychology.private_agenda,
      agenda_progress_steps: npc.psychology.agenda_progress_steps ?? [],
      last_events_chain: npcPastEvents,
      last_memories: npc.memories.slice(-2),
      known_rumors: knownRumors,
    };
  });

  const rawResponse = await callLLM({
    config: llmConfig,
    jsonMode: true,
    messages: [
      { role: "system", content: offscreenAgentPrompt },
      {
        role: "user",
        content: JSON.stringify({
          mode: "simulate_offscreen_events",
          ingame_datetime: world.tracked_variables.ingame_datetime,
          day_of_week: world.tracked_variables.day_of_week,
          elapsed_minutes: elapsedMinutes,
          protagonist_location: {
            macro: world.tracked_variables.macro_location,
            micro: world.tracked_variables.micro_location,
          },
          offscreen_npcs: offscreenPayload,
        }),
      },
    ],
  });

  const parsed = JSON.parse(rawResponse || "{}");
  const newlyArrivedNpcIds: string[] = [];

  if (Array.isArray(parsed.npc_offscreen_updates)) {
    for (const upd of parsed.npc_offscreen_updates) {
      const npc = npcs.find((n) => n.id === upd.npc_id);
      if (!npc) continue;
      if (upd.current_location) npc.location_state.current_location = upd.current_location;
      if (upd.current_activity) npc.location_state.current_activity = upd.current_activity;
      npc.location_state.in_transit = upd.in_transit ?? undefined;

      if (upd.new_agenda_step_completed) {
        npc.psychology.agenda_progress_steps = [
          ...(npc.psychology.agenda_progress_steps ?? []),
          upd.new_agenda_step_completed,
        ];
      }

      if (upd.arrived_at_protagonist_scene) {
        npc.location_state.is_present = true;
        npc.location_state.current_location = world.tracked_variables.micro_location;
        newlyArrivedNpcIds.push(npc.id);
      }
    }
  }

  let nextEventId = (allEvents.at(-1)?.id ?? 100) + 1;
  const offscreenEvents: WorldEvent[] = (parsed.offscreen_events ?? []).map(
    (ev: Omit<WorldEvent, "id" | "turn_id" | "branch_id">) => ({
      ...ev,
      id: nextEventId++,
      turn_id: turnId,
      branch_id: branchId,
      scope: "offscreen" as const,
    })
  );

  return { offscreenEvents, newlyArrivedNpcIds };
}

/**
 * Dedicated UI Button Handler: "⏩ Advance Time & Simulate World"
 * Allows the player to click a button in the UI (+15m, +1h, +3h, Until Evening, Until Tomorrow 07:00, or Montage Skip)
 * and have the engine:
 * 1. Advance the clock & recalculate all 6 Needs Ladders realistically
 * 2. Simulate sequential off-screen NPC events, 2-event memories, and End-of-Day NPC Diaries
 * 3. Detect if any off-screen NPC arrives at the protagonist's location during the window
 * 4. Have the Narrator Agent simulate the entire passage of time in rich sensory prose + render updated scene visuals
 */
export async function advanceTimeAndSimulateWorld(params: {
  preset: AdvanceTimePreset;
  turnId: number;
  branchId: string;
  world: WorldCard;
  npcs: NPCCard[];
  allEvents: WorldEvent[];
  chatHistory: ChatTurn[];
  promptConfig: PromptStackConfig;
  agentPrompts: {
    offscreenDiaryAgent: string;
    variableEventAgent: string;
    visualAgent: string;
    memorySynthesizer: string;
  };
  routing: {
    chatAgent: LLMProviderConfig;
    utilityAgent: LLMProviderConfig;
    imageProvider?: ImageProviderConfig;
  };
}): Promise<{
  assistantProse: string;
  elapsedMinutes: number;
  offscreenEvents: WorldEvent[];
  generatedDiaries: NPCDiaryEntry[];
  newlyArrivedNpcIds: string[];
  generatedImage?: { imageUrl: string; provider: string };
}> {
  const {
    preset,
    turnId,
    branchId,
    world,
    npcs,
    allEvents,
    chatHistory,
    promptConfig,
    agentPrompts,
    routing,
  } = params;

  const elapsedMinutes =
    preset.type === "minutes"
      ? preset.minutes
      : preset.type === "until_next_meal"
        ? 120
        : preset.type === "until_evening"
          ? 240
          : preset.type === "until_tomorrow_morning"
            ? 540
            : preset.days * 1440;

  world.tracked_variables.time_mode = elapsedMinutes >= 1440 ? "montage" : "live";

  // 1. Simulate sequential off-screen NPC arcs across the elapsed time window
  const { offscreenEvents, newlyArrivedNpcIds } = await simulateSequentialOffscreenWorld({
    turnId,
    branchId,
    elapsedMinutes,
    world,
    npcs,
    allEvents,
    offscreenAgentPrompt: agentPrompts.offscreenDiaryAgent,
    llmConfig: routing.utilityAgent,
  });
  allEvents.push(...offscreenEvents);

  // 2. Synthesize 2-event memories for off-screen NPCs who accumulated 2 events
  const allEventsById = new Map<number, WorldEvent>(allEvents.map((e) => [e.id, e]));
  await processEventsAndConsolidateMemories({
    turnId,
    branchId,
    newEvents: offscreenEvents,
    allEventsById,
    npcs,
    nextMemoryIdStart: Date.now(),
    synthesizeMemory: async ({ npc, events, nextMemoryId }) => {
      const memRaw = await callLLM({
        config: routing.utilityAgent,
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
        created_at_turn_id: turnId,
        branch_id: branchId,
        source_event_ids: [events[0].id, events[1].id],
        content: parsed.content ?? "",
        datetime: parsed.datetime ?? events[1].ingame_date,
        tags: parsed.tags ?? [],
      };
    },
  });

  // 3. Build synthetic time-advance directive for the Narrator / Chat Agent
  const arrivedNames = npcs
    .filter((n) => newlyArrivedNpcIds.includes(n.id))
    .map((n) => n.name);

  const syntheticCommand = `[⏩ ADVANCE TIME COMMAND: Advance time by ${elapsedMinutes} minutes (${preset.type}). ${
    preset.activityHint ? `Protagonist activity during this window: ${preset.activityHint}.` : ""
  } Simulate the environment, shifting light/weather, bodily needs decay, and ambient world movement around ${
    world.protagonist.pov_anchor
  } without taking uncommanded decisions for them.${
    arrivedNames.length
      ? ` During this time window, ${arrivedNames.join(", ")} arrive(s) at ${world.tracked_variables.micro_location}—narrate their arrival naturally.`
      : ""
  }]`;

  const compiledStack = buildPromptStack({
    world,
    npcs,
    recentEvents: allEvents.filter((e) => e.scope === "onscreen").slice(-15),
    chatHistory,
    memoryQueryTags: arrivedNames,
    config: promptConfig,
  });

  const assistantProse = await callLLM({
    config: routing.chatAgent,
    messages: [
      { role: "system", content: compiledStack.cachedStaticPrefix, cacheControl: true },
      { role: "system", content: compiledStack.dynamicContext },
      ...compiledStack.recentChatTurns.flatMap((t) => [
        { role: "user" as const, content: t.user_input },
        { role: "assistant" as const, content: t.assistant_prose },
      ]),
      {
        role: "user",
        content: `${syntheticCommand}\n\n---\n\n${compiledStack.postHistoryContext}`,
      },
    ],
  });

  // 4. Update Clock, Vitals Ladders & Visuals in Parallel
  const [visualRaw, stateRaw] = await Promise.all([
    callLLM({
      config: routing.utilityAgent,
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
      config: routing.utilityAgent,
      jsonMode: true,
      messages: [
        { role: "system", content: agentPrompts.variableEventAgent },
        {
          role: "user",
          content: JSON.stringify({
            previous_variables: world.tracked_variables,
            forced_elapsed_minutes: elapsedMinutes,
            present_npcs: npcs
              .filter((n) => n.location_state.is_present)
              .map((n) => ({ id: n.id, name: n.name })),
            user_input: syntheticCommand,
            latest_turn_prose: assistantProse,
          }),
        },
      ],
    }),
  ]);

  const visualData = JSON.parse(visualRaw || "{}");
  const stateData = JSON.parse(stateRaw || "{}");

  const previousDatePrefix = world.tracked_variables.ingame_datetime.split(",")[0].trim();
  if (stateData.updated_variables) {
    world.tracked_variables = {
      ...world.tracked_variables,
      ...stateData.updated_variables,
      vitals: sanitizeVitalsLadders(
        stateData.updated_variables.vitals,
        world.tracked_variables.vitals
      ),
    };
  }
  const newDatePrefix = world.tracked_variables.ingame_datetime.split(",")[0].trim();

  // 5. If the day rolled over (or overnight sleep), generate 1st-person NPC Diaries!
  let generatedDiaries: NPCDiaryEntry[] = [];
  if (stateData.day_rolled_over || newDatePrefix !== previousDatePrefix || elapsedMinutes >= 480) {
    generatedDiaries = await generateEndOfDayNpcDiaries({
      npcs,
      ingameDatePrefix: previousDatePrefix,
      turnId,
      branchId,
      generateDiary: async ({ npc, dayMemories, ingameDate, nextDiaryId }) => {
        const diaryRaw = await callLLM({
          config: routing.utilityAgent,
          jsonMode: true,
          messages: [
            { role: "system", content: agentPrompts.offscreenDiaryAgent },
            {
              role: "user",
              content: JSON.stringify({
                mode: "generate_npc_diary",
                npc: {
                  id: npc.id,
                  name: npc.name,
                  age: npc.age,
                  personality: npc.psychology.personality,
                  voice_and_tics: npc.psychology.voice_and_tics,
                  private_agenda: npc.psychology.private_agenda,
                },
                ingame_date: ingameDate,
                todays_memories: dayMemories,
              }),
            },
          ],
        });
        const parsed = JSON.parse(diaryRaw || "{}");
        return {
          id: nextDiaryId,
          npc_id: npc.id,
          created_at_turn_id: turnId,
          branch_id: branchId,
          ingame_date: parsed.ingame_date ?? ingameDate,
          mood: parsed.mood ?? "Reflective",
          title: parsed.title ?? `Journal Entry — ${ingameDate}`,
          content: parsed.content ?? "",
          updated_private_agenda: parsed.updated_private_agenda,
          tags: parsed.tags ?? ["diary"],
        };
      },
    });
  }

  let generatedImage: { imageUrl: string; provider: string } | undefined;
  if (routing.imageProvider && visualData.txt2img_payload?.positive_prompt) {
    generatedImage = await generateSceneImage(routing.imageProvider, {
      positivePrompt: visualData.txt2img_payload.positive_prompt,
      negativePrompt: visualData.txt2img_payload.negative_prompt,
    });
  }

  return {
    assistantProse,
    elapsedMinutes,
    offscreenEvents,
    generatedDiaries,
    newlyArrivedNpcIds,
    generatedImage,
  };
}

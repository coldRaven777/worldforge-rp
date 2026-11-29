# WorldForge RP — Master Project Specification (`PROJECT.md`)

> **Vision:** A next-generation, world-centric LLM roleplaying frontend and multi-agent simulation engine. Instead of SillyTavern's character-card paradigm (where the user chats with a single character sheet), **WorldForge** simulates an entire living universe driven by **World Cards**, dynamic on-the-fly **NPCs with segregated event-based private memories**, **autonomous variable tracking**, and **3D-aware atomic visual state tracking** for every turn.

---

## 1. Core Philosophy & Paradigm Shift

| Dimension | Traditional RP Frontends (SillyTavern) | WorldForge RP |
| :--- | :--- | :--- |
| **Primary Unit** | Character Card (`char_name`, `description`, `first_mes`) | **World Card** (Universe rules, lore gates, tracked variables schema, initial location, protagonist sheet, seed NPCs, first message) |
| **NPC Lifecycle** | Manually pre-authored cards or static lorebook entries | **Dynamic CRUD on the fly** via the **NPC Keeper Agent** — spawned, updated, moved across locations, and persisted automatically |
| **Knowledge & Memory** | Shared chat context (every NPC accidentally knows everything in chat history) | **Strict Anti-Omniscience & Presence-Gated Memories** — NPCs only record **Events** they were physically present for; every **2 events** synthesize into a subjective **1st-person private memory** (`"I..."`) |
| **State & Variables** | Manual Author's Note edits or fragile regex extensions | **Dedicated Variable & State Agents** — deterministic JSON state tracking time/date, qualitative vitals ladders, inventory, schedules, and custom World Card variables |
| **Visual Consistency** | LLM guesses outfits from chat history; clothes drift or vanish | **Atomic Visual Lock State + Visual Agent** — mandatory real-actor faceclaims (`(younger)` for minors), explicit colour/make/size/fit/fabric for every garment, persistent accessories, 3D spatial layout |
| **Prompt Architecture** | Monolithic or complex preset spaghetti | **Fully Editable, Modular Prompt Stack** with strict separation between **Simulation Behavior (System)** and **Output Contract (Post-History)** |

---

## 2. Prompt Stack Architecture (Top-to-Bottom Context Order)

### Stability & KV-Cache Analysis
To maximize **prompt-caching hit rates** (on OpenRouter and NanoGPT) while preventing **"Lost in the Middle" attention decay** and **Omniscience Bleed**, the prompt stack is ordered from **most static at the top** to **most dynamic and generation-critical at the bottom**.

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ [1] SYSTEM PROMPT (Editable)                                    [STATIC]   │
│     Simulation & behavior rules ONLY: Role, POV & Agency Lock,             │
│     Multi-Action Commands rule, Physical Acts Mandate, Anti-Omniscience,   │
│     Off-Screen life rules, Live vs. Montage time rules. Zero output tags.  │
├────────────────────────────────────────────────────────────────────────────┤
│ [2] WORLD CARD DEFINITION (Editable)                            [STATIC]   │
│     Universe description, era/culture baseline, magic/tech rules,          │
│     Knowledge Gates (e.g., Year 1-7 unlocks), Protagonist base sheet.      │
├────────────────────────────────────────────────────────────────────────────┤
│ [3] LAYERED STORY SUMMARY (Protagonist-Scoped)                  [SEMI-STATIC]
│     • Tier A: Macro Arc Summary (updates every ~25 turns — cached!)        │
│     • Tier B: Active Threads, Promises, Debts & Rumors-in-Flight Ledger    │
│     *Scoped strictly to protagonist-witnessed history to prevent bleed.*   │
├────────────────────────────────────────────────────────────────────────────┤
│ [4] PRESENT NPCs INJECTION (Knowledge-Segregated)               [DYNAMIC]  │
│     For EACH NPC currently in `scene.present_npcs`:                        │
│     • Bio, Personality, Voice/Tics, Current Goal, Relationship to Player   │
│     • Private Relevant Memories (top-K tag/semantic match + last 3 recent) │
│     • Knowledge Firewall note (what this NPC explicitly does NOT know)     │
├────────────────────────────────────────────────────────────────────────────┤
│ [5] RECENT EVENTS LOG (Turns N-25 to N-11)                      [DYNAMIC]  │
│     Compact structured events that just scrolled out of the 10-turn window │
│     so immediate continuity never drops when raw turn 11 ages out.         │
├────────────────────────────────────────────────────────────────────────────┤
│ [6] ONGOING CHAT HISTORY (Last 10 Turns)                        [DYNAMIC]  │
│     Raw user inputs + assistant prose responses (metadata stripped or      │
│     kept configurable so old outfits in turn N-8 don't pollute turn N).    │
├────────────────────────────────────────────────────────────────────────────┤
│ [7] AUTHOR'S NOTE / DIRECTOR STEERING (Editable)                [DYNAMIC]  │
│     Immediate scene steering, tone overrides, or mandatory plot hooks.     │
├────────────────────────────────────────────────────────────────────────────┤
│ [8] INJECTED LIVE STATE & VISUAL LOCK SNAPSHOT                  [CRITICAL] │
│     • Current Date, Time, Weather, Macro/Micro Location                    │
│     • Tracked World Variables & Qualitative Needs Ladders (🍽️⚡🧼🚻🔥❤️)   │
│     • Off-Screen NPC Location Ledger (`NPC — Location — Activity`)         │
│     • CURRENT 3D SCENE & CHARACTER VISUAL LOCK:                            │
│       Full canonical visual lines for the Protagonist + every Present NPC  │
│       (Mandatory Faceclaim, age, gender, ethnicity, height/build, hair,    │
│       facial features, EVERY piece of clothing with colour/make/size/fit/  │
│       fabric/pattern, and EVERY worn accessory with colour).               │
├────────────────────────────────────────────────────────────────────────────┤
│ [9] POST-HISTORY INSTRUCTIONS (Editable)                        [CRITICAL] │
│     Output format contract, Visual Lock rewrite rules, Off-Screen &        │
│     Thought block rules (if enabled), and the Pre-Output Self-Checklist.   │
└────────────────────────────────────────────────────────────────────────────┘
```

### Architectural Answers to Key Design Questions
1. **Should we include a Layered Rolling Summary of the whole story (`[3]`)?**
   - **Yes, using a Two-Tier Protagonist-Scoped Summary.**
   - **Why:** Without it, anything older than 10 turns that isn't tied to a currently present NPC's personal memory vanishes. However, a naive omniscient summary causes **knowledge contamination** (NPCs magically knowing off-screen facts).
   - **Solution:** Tier A (*Macro Chapter Rollup*, updated every 25 turns so it stays KV-cached) and Tier B (*Active Threads & Promises Ledger*, updated when quests/promises change) only record facts from the **protagonist's perspective**, while off-screen facts stay inside the off-screen ledger or individual NPC memories.
2. **Where should the Detailed Visual Description of characters live — in `[4] NPC Injection` or `[8] Injected Variables`?**
   - **Store immutable anatomy in the NPC record, compile and inject the FULL active Visual Lock at `[8]` right above Post-History.**
   - **Why:** If an NPC's outfit is injected at `[4]` (above 10 turns of chat history), the LLM suffers from **recency bias** and will hallucinate clothes mentioned 4 turns ago in the chat history instead of the current state. By placing the compiled **Scene + Character Visual State Snapshot** at `[8]` (immediately adjacent to `[9] Post-History Instructions`), the model sees the exact current clothing/accessory state right before generating the turn.

---

## 3. Data Schemas

### 3.1 World Card (`WorldCard`)
```json
{
  "id": "world_hogwarts_au_1991",
  "name": "Hogwarts AU — The Girl Who Lived (1991)",
  "version": "1.0.0",
  "author": "Miguel",
  "description": "British Wizarding World life simulation starting September 1991...",
  "world_rules": "Patriarchal, insular British Wizarding society; Yearly Knowledge Gates...",
  "knowledge_gates": {
    "current_tier": 1,
    "tiers": {
      "1": ["Hogwarts", "Sorting", "Basic magic", "Philosopher's Stone rumor"],
      "2": ["Basilisk", "Parseltongue", "Chamber of Secrets"]
    }
  },
  "protagonist": {
    "id": "char_protagonist",
    "name": "Caroline Lily Potter",
    "pov_anchor": "the potter",
    "age": 11,
    "gender": "female",
    "ethnicity": "white British",
    "faceclaim": "Mackenzie Foy (younger)",
    "height_build": "petite, slender",
    "hair": "shoulder-length messy jet-black hair",
    "eyes": "bright emerald-green eyes",
    "distinguishing_marks": "faint lightning-bolt scar on forehead",
    "garments": [
      {
        "slot": "outerwear",
        "colour": "black",
        "make": "Madam Malkin's",
        "size": "XS",
        "fit": "regular fit",
        "fabric": "heavy wool",
        "pattern": "solid",
        "emblems": "silver-and-green Slytherin crest on left breast",
        "description": "black Madam Malkin's wool student robe (size XS, regular fit, solid, Slytherin crest on left breast)"
      }
    ],
    "accessories": [
      {
        "colour": "dark-green and silver",
        "type": "tie",
        "detail": "silk Slytherin house tie pinned neatly at collar"
      }
    ]
  },
  "tracked_variables": {
    "ingame_datetime": "02-09-1991, 08:15",
    "day_of_week": "Monday",
    "time_mode": "live",
    "macro_location": "Hogwarts Castle, Scotland 🏴󠁧󠁢󠁳󠁣󠁴󠁿",
    "micro_location": "Great Hall — Slytherin Table",
    "weather": "Overcast Scottish morning, mist against high enchanted windows",
    "vitals": {
      "hunger": "Peckish",
      "energy": "Rested",
      "hygiene": "Fresh",
      "bladder_bowel": "Fine",
      "arousal": "Unaroused",
      "health": "Healthy"
    },
    "custom": {
      "school_year": 1,
      "house_points_slytherin": 0,
      "galleons": 45
    }
  },
  "variable_definitions": [
    {
      "key": "vitals.hunger",
      "type": "ladder",
      "rungs": ["Sated", "Full", "Peckish", "Hungry", "Ravenous", "Starving"],
      "rule": "Advances by elapsed time x physical exertion; resets on meals."
    },
    {
      "key": "vitals.energy",
      "type": "ladder",
      "rungs": ["Rested", "OK", "Tired", "Weary", "Collapsing"],
      "rule": "Decays over waking hours and exertion; resets on sleep."
    },
    {
      "key": "vitals.hygiene",
      "type": "ladder",
      "rungs": ["Fresh", "Clean", "OK", "Sweaty", "Filthy"],
      "rule": "Decays with time, heat, and physical acts; socially visible to NPCs."
    },
    {
      "key": "vitals.bladder_bowel",
      "type": "ladder",
      "rungs": ["Fine", "Need", "Urgent", "Emergency"],
      "rule": "Advances after meals/drinks and hours elapsed."
    },
    {
      "key": "vitals.arousal",
      "type": "ladder",
      "rungs": ["Unaroused", "Curious", "Receptive", "Aching"],
      "rule": "Shifts contextually based on stimuli and intimacy."
    },
    {
      "key": "vitals.health",
      "type": "ladder",
      "rungs": ["Healthy", "Sore", "Injured/Ill", "Critical"],
      "rule": "Named conditions persist until realistically treated."
    }
  ],
  "seed_npcs": [],
  "first_message": "The enchanted ceiling of the Great Hall mirrors the low grey clouds rolling off the Black Lake..."
}
```

### 3.2 Dynamic NPC Record (`NPCCard`)
```json
{
  "id": "npc_kateryna_korolova",
  "name": "Kateryna Korolova",
  "age": 16,
  "gender": "female",
  "ethnicity": "white Ukrainian",
  "faceclaim": "Sophie Turner (younger)",
  "is_minor": true,
  "physical": {
    "height_build": "petite, slender",
    "hair": "long wavy ginger hair",
    "eyes": "blue-grey eyes",
    "facial_features": "pale freckled skin, sharp cheekbones",
    "distinguishing_marks": "slight dark circles under eyes from late-night coding"
  },
  "visual_state": {
    "garments": [
      "oversized faded-black cotton hoodie (size L, loose fit, unbranded, solid, worn cuffs)",
      "dark-blue denim skinny jeans (size XS, slim fit, Levi's, solid)",
      "scuffed black-and-white canvas Vans trainers (size 37)"
    ],
    "accessories": [
      "thin silver wire-frame rectangular glasses",
      "charcoal-grey nylon laptop backpack (slung over both shoulders)"
    ],
    "current_position": "hunched over the corner desk, three paces left of the borges"
  },
  "psychology": {
    "bio": "Ukrainian-born prodigy programmer living in Barreiro since age 7...",
    "personality": "Severe social anxiety around strangers, razor-sharp at a terminal, fiercely loyal once trusted",
    "voice_and_tics": "Speaks softly with a faint Eastern European cadence; adjusts her glasses when nervous",
    "likes": ["Linux kernels", "energy drinks", "quiet rooms"],
    "dislikes": ["loud men", "her stepfather Maxim", "crowded buses"],
    "fears": ["Maxim hurting her brother Alex", "abandonment"],
    "private_agenda": "Finish the gravitational anomaly prediction script to earn enough money to get Alex and Valentyna away from Maxim."
  },
  "location_state": {
    "current_location": "Miguel's Garage Lab, Barreiro",
    "is_present": true,
    "current_activity": "Compiling the Kerr anomaly scraper"
  },
  "relationships": {
    "char_protagonist": {
      "trust": "Cautious respect",
      "affection": "Curious attachment",
      "notes": "Sees Miguel as eccentric but safe compared to Maxim."
    }
  },
  "unconsolidated_event_ids": [123]
}
```

### 3.3 Atomic Event (`WorldEvent`) & Presence-Gated NPC Memory (`NPCMemory`)
Events are logged every turn. **Crucially, an NPC only receives an event in their personal queue if they are in `present_npcs` (or explicitly witnessed it).**

```json
// Atomic Event (stored in global event log & mapped to present_npcs)
{
  "id": 123,
  "turn_number": 14,
  "event_type": "conversation",
  "content": "NPC A spoke with NPC B about x, y, z; NPC B reacted defensively and refused the proposal.",
  "present_npcs": ["npc_a", "npc_b", "npc_c"],
  "location": "Slytherin Common Room",
  "ingame_date": "21-12-2010, 14:20"
}
```

**The 2-Event Memory Consolidation Rule:**
Every time a specific NPC accumulates **2 unconsolidated events** in their presence queue (e.g., Event `#123` speaking with NPC B + Event `#124` reading a book alone), the **Memory Synthesizer** generates a subjective, **first-person memory** from that NPC's point of view and clears their 2-event buffer:

```json
// Generated NPC Memory (belongs ONLY to npc_a)
{
  "id": 621,
  "npc_id": "npc_a",
  "source_event_ids": [123, 124],
  "content": "On the afternoon of 21 of December I spoke with NPC B about x, y, z and their reaction was not the best. Then, to calm myself, I went to read a book.",
  "datetime": "21-12-2010 afternoon",
  "tags": ["sad", "speaking with NPC B", "reading", "Slytherin Common Room"],
  "emotional_valence": "sad / defensive",
  "importance": 0.75
}
```
> **Edge-Case Safeguard (Scene Exit Flush):** If an NPC has `1` unconsolidated event and **leaves the scene** (transitions from `present -> offscreen`) for 3+ turns, a flush option can either hold that 1 event until their next off-screen/on-screen event pairs with it, or flush on major Montage time-skips so memories never get stranded across a 10-day skip.

### 3.4 Autonomous Off-Screen NPC Life, Causal Continuity & Personal Diaries (`NPCDiaryEntry`)
NPCs do **not** freeze when the protagonist leaves the room, and their off-screen events are strictly governed by **Causal Continuity**, **Anti-Omniscience**, and **Anti-Omnipresence**:

1. **Physical Context Firewall (Zero Omniscience Guaranteed):**
   - When `simulateSequentialOffscreenWorld()` (`src/engine/time-and-offscreen.ts`) calls the Off-Screen Agent, **it NEVER sends the protagonist's current turn prose or private actions**.
   - Off-screen NPCs only know their own memories, their `last_events_chain`, and `rumors_in_flight` where their ID is in `known_by_npc_ids`.
2. **Sequential Causal Chains (`last_events_chain` + `previous_event_id` + `agenda_progress_steps`):**
   - Every off-screen NPC carries their last 3 off-screen events and completed `agenda_progress_steps`. Each new off-screen event must be the direct `cause → effect` continuation of their previous event (linked via `previous_event_id`), preventing random or repetitive off-screen beats.
3. **Anti-Omnipresence & Travel-Time Tracking (`in_transit`):**
   - An NPC can only be in one location at a time. If moving from `Location A` to `Location B` takes 30 minutes and only 10 minutes elapsed this turn, the NPC is placed in `in_transit: { from_location, to_location, remaining_minutes: 20 }` rather than teleporting.
   - If an off-screen NPC's schedule or travel brings them to the protagonist's location (`arrived_at_protagonist_scene: true`), the Narrator organically brings them into the scene.
4. **Realistic Action-Based Clock Advancement (`enacted_action_costs`):**
   - Every turn calculates elapsed minutes from what the player actually did (summing multi-beat commands sequentially):
     - Short dialogue / minor beat: `10 min`
     - Eating a meal / snack: `15–30 min` (resets `hunger` toward `Full`/`Sated`)
     - Toilet / bathing: `10 min` / `20–30 min` (resets `bladder_bowel` / `hygiene`)
     - Local walk / transit: `10–60 min` (by distance)
     - Class / work shift / lab assembly / study: `30–90 min`
     - Daytime nap / Full night's sleep: `30–120 min` / `wakes ~07:00 next morning`
5. **Dedicated UI Button: `"⏩ Advance Time & Simulate World"` (`advanceTimeAndSimulateWorld`):**
   - Right in the Top HUD Bar (`[⏩ Advance Time ▾]`: `+15 min`, `+1 hr`, `+3 hrs`, `Until Next Meal`, `Until Evening`, `Until Tomorrow 07:00`, or `Custom Skip`), the user can advance time with one click.
   - Clicking it advances the clock, updates all 6 qualitative Needs Ladders (`🍽️⚡🧼🚻🔥❤️`), steps off-screen NPCs through their causal chains (generating `offscreen` events, 2-event memories, and End-of-Day **NPC Diaries**), detects if any NPC arrives at the player's location, and has the **Narrator Agent** simulate the entire passage of time in rich sensory prose + render the updated scene via the **Visual Agent**.
6. **Per-NPC Private Diaries (`NPCDiaryEntry`):**
   - At the **end of each in-game day** (or after a high-importance emotional milestone), active NPCs write an unfiltered **1st-person Diary Entry** synthesizing *both* their on-screen interactions with the protagonist and their off-screen personal life that day, evolving their `private_agenda` for tomorrow:
```json
{
  "id": 901,
  "npc_id": "npc_kateryna_korolova",
  "ingame_date": "21-12-2010, 23:15",
  "mood": "Anxious but quietly hopeful",
  "title": "The Garage by the Ferry Terminal",
  "content": "I still don't know if I'm crazy for trusting this physicist from Barreiro, but his garage was quiet and he didn't shout once... After I left his lab, I picked Alex up from school and we stayed at the Municipal Library until closing so we wouldn't have to hear Maxim slamming the kitchen cabinets...",
  "updated_private_agenda": "Bring the compiled Python solver to Miguel's garage tomorrow afternoon.",
  "tags": ["the borges", "Alex", "Maxim", "Kerr equations", "diary"]
}
```
3. **Production Scalability Safeguards (5,000+ Turns Ready):**
   - **Merged Single-Pass Pre-Turn Director (`prompts/agents/pre-turn-director.md`):** Combines Input Pass 1 & 2 into one ~600ms JSON call so prose streaming starts with minimal latency.
   - **Two-Tier NPC Memory (Episodic + Core Rollup):** Every 2 events create a Tier-2 Episodic Memory; every **10 episodic memories** automatically compress into a permanent Tier-1 `core_memory_summary` bullet on the NPC card so prompt injection stays under ~350 tokens forever.
   - **Turn-Indexed Immutable Snapshots (`src/engine/snapshot-store.ts`):** Every turn saves a `TurnSnapshot(turn_id, branch_id)`. Swiping, regenerating, editing, or branching a `worldline_z` deterministically rolls back variables, outfits, events, memories, and diary entries.
   - **Deterministic Kill-Switch Validators (`src/engine/validators.ts`):** Code-level enforcement of mandatory real-actor Faceclaims (`(younger)` for minors), explicit garment/accessory colour words, and valid qualitative Needs Ladder rungs.

---

## 4. Multi-Agent Pipeline (Input & Output Passes)

### 4.1 Critique & Refinement of the Input Pipeline
In your draft, the Input pipeline had:
1. *Extract Data -> update variables or not*
2. *NPC Keeper -> NPC CRUD, keeps track of NPCs, injects them, assigns memories*
3. *Send to LLM*

**Why this needs a specific refinement:**
If you update time and vitals *both* on Input Pass 1 *and* on Output Pass 3, you risk **double-advancing the clock** or updating state for an action the world interrupts. However, you **must** update *spatial, presence, outfit-command, and memory-retrieval state* on Input before the Chat Agent runs!

Here is the refined, low-latency **3-Step Input Pipeline**:

```text
USER INPUT ("I walk into the Great Hall, take off my wet cloak, sit by Daphne, and ask about the rumor.")
   │
   ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ INPUT PASS 1: Input Intent & Pre-Turn State Extractor (Fast Structured LLM)│
│ • Detects commanded location change ("Great Hall")                         │
│ • Detects immediate player equipment/clothing changes ("takes off cloak")  │
│ • Detects Time Mode: Live (beat-to-beat) vs. Montage (explicit time skip)  │
│ • Counts distinct player sub-actions (for Multi-Action Command enforcement)│
│ • Extracts memory search queries & tags: ["rumor", "Great Hall", "Daphne"] │
└────────────────────────────────────────────────────────────────────────────┘
   │
   ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ INPUT PASS 2: NPC Keeper & Context Assembler Agent                         │
│ • Updates `present_npcs` for the target location (adds Daphne + anyone     │
│   scheduled to be in the Great Hall at this hour; moves old room NPCs to   │
│   off-screen).                                                             │
│ • NPC CRUD: If user addresses a brand-new or unnamed NPC ("I ask the       │
│   waitress..."), spawns a full persistent NPC sheet immediately with a     │
│   locked real-actor Faceclaim and complete colour/make/fit clothing state. │
│ • Queries each present NPC's private memory bank using Pass 1 tags +       │
│   recency, injecting ONLY their segregated memories into Slot [4].         │
│ • Compiles Slot [8] (Live Variables + 3D Scene & Visual Lock Snapshot).    │
└────────────────────────────────────────────────────────────────────────────┘
   │
   ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ INPUT PASS 3: Prompt Compiler -> Dispatch to Chat Agent                    │
│ • Assembles Slots [1] through [9] in exact order and streams response.     │
└────────────────────────────────────────────────────────────────────────────┘
```

### 4.2 The 3-Pass Output Pipeline (Streaming + Parallel Post-Processing)
Once the prompt is sent, the Output pipeline executes in **3 specialized agent passes** (with Passes 2 and 3 running **in parallel** the instant Pass 1 completes so the UI feels instantaneous):

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ OUTPUT PASS 1: The Chat Agent (Streams live to UI)                         │
│ • Roleplays the world, physics, and present NPCs in strict POV.            │
│ • Never speaks, thinks, decides, or acts for the protagonist.              │
│ • Resolves multi-action commands sequentially beat-by-beat.                │
│ • Can optionally emit `<thought>` (NPC private thoughts) and `<offscreen>` │
│   (3 off-screen world beats), parsed into clean UI drawers.                │
└───────────────┬────────────────────────────────────────────┬───────────────┘
                │ (Runs in Parallel)                         │ (Runs in Parallel)
                ▼                                            ▼
┌──────────────────────────────────────────┐  ┌──────────────────────────────────────────┐
│ OUTPUT PASS 2: The Visual Agent          │  │ OUTPUT PASS 3: Variable, Event &         │
│ • Extracts atomic 3D scene layout        │  │                Memory Updater Agent      │
│   (lighting source/temp, weather, ground │  │ • Advances `ingame_datetime` based on    │
│   materials, persistent props, relative  │  │   what happened (min 10m in Live mode,   │
│   character positions).                  │  │   or Montage skip calculation).          │
│ • Updates every present character's      │  │ • Updates Qualitative Needs Ladders      │
│   Visual Lock line:                      │  │   (🍽️Hunger, ⚡Energy, 🧼Hygiene,        │
│   - Enforces mandatory real-actor        │  │   🚻Bladder/Bowel, 🔥Arousal, ❤️Health)  │
│     Faceclaim (`(younger)` if minor)     │  │   and custom World Card variables.       │
│   - Enforces explicit colour, make,      │  │ • NPC Keeper Post-Check: registers any   │
│     size, fit, fabric, pattern on EVERY  │  │   new NPC introduced by the Chat Agent.  │
│     garment and colour on EVERY accessory│  │ • Extracts atomic `WorldEvent`(s) with   │
│   - Keeps unchanged values word-for-word │  │   `present_npcs` and `ingame_date`.      │
│     identical; updates dirty/wet/removed │  │ • Appends event IDs to each present      │
│     clothes immediately.                 │  │   NPC's event buffer.                    │
│ • Synthesizes a model-tuned `txt2img`    │  │ • TRIGGER: For every NPC whose buffer    │
│   prompt and dispatches it to:           │  │   reaches 2 events, runs the Memory      │
│   fal.ai / Local ComfyUI / Graydient AI  │  │   Synthesizer -> saves 1st-person memory.│
└──────────────────────────────────────────┘  └──────────────────────────────────────────┘
```

> **Why separating the Visual Agent & Variable Agent from the Chat Agent is a game-changer:**
> In SillyTavern, a single LLM call has to write a huge `<details>` visual block, update 6 needs ladders, write 3 off-screen beats, write NPC thoughts, write a header code block, *and* write 400+ words of literary prose — which degrades prose quality and burns output tokens on expensive frontier models.
> By offloading the **Visual Lock + txt2img synthesis** to the **Visual Agent** and **Variable/Event/Memory extraction** to the **Updater Agent**, the **Chat Agent** can dedicate 100% of its token budget and attention to **world simulation and rich sensory prose** (while still allowing inline `<details>` generation if the user prefers single-pass mode!).

---

## 5. LLM & Image Generation Provider Integrations

### 5.1 Native LLM Providers (Per-Agent Routing)
Each agent in the pipeline (Chat Agent, Input Router, NPC Keeper, Visual Agent, Variable/Event Updater, Memory Synthesizer) can be assigned its own provider, model, temperature, and sampling parameters:
1. **OpenRouter (Native Integration)**
   - Full model catalog discovery (`GET /api/v1/models`) with context length & pricing metadata
   - Automatic **Prompt Caching** headers (`cache_control: {"type": "ephemeral"}` for Anthropic/Gemini/DeepSeek) on Slots `[1]-[3]`
   - Provider routing preferences (`provider.order`, `allow_fallbacks`, `quantizations`, `nitro` throughput mode for utility agents)
   - Reasoning token support (`reasoning: { effort: "medium" }` / `<think>` stripping)
2. **NanoGPT (Native Integration)**
   - Native support for `https://nano-gpt.com/api/v1/chat/completions` and model listing
   - Seamless support for uncensored RP models, DeepSeek, Claude, Gemini, and specialized fine-tunes hosted on NanoGPT
3. **Recommended Multi-Model Preset:**
   - **Chat Agent:** High-prose frontier/RP model (e.g., Claude 3.7/4 Sonnet, DeepSeek V3/R1, Gemini Pro, or favourite NanoGPT RP model)
   - **Utility Agents (Input Router, Variable Updater, Visual Agent, Memory Synthesizer):** Fast, high-structured-output model (e.g., Gemini Flash, DeepSeek V3, Qwen-2.5-72B, or GPT-4o-mini) with JSON Schema enforcement.

### 5.2 Native Image Generation Providers (`txt2img`)
The **Visual Agent** outputs both the canonical **Character/Scene Visual State** and a provider-ready **Positive + Negative Prompt** (supporting booru tags, natural language Flux/Chroma prompts, or faceclaim-anchored prompts):

1. **fal.ai (Native REST / Queue Client)**
   - Supports any fal endpoint (`fal-ai/flux-pro/v1.1-ultra`, `fal-ai/flux/dev`, `fal-ai/krea-wan`, custom LoRA endpoints)
   - Async queue polling + webhook/stream status updates
2. **Local ComfyUI (Native WebSocket + API Workflow Engine)**
   - Connects directly to `http://127.0.0.1:8188`
   - Import any ComfyUI `workflow_api.json` and bind dynamic placeholders (`{{positive_prompt}}`, `{{negative_prompt}}`, `{{seed}}`, `{{width}}`, `{{height}}`) to specific node inputs
   - Real-time step progress bar via ComfyUI `/ws` WebSocket
3. **Graydient AI (Native API v3 Hybrid Stream + Poll Engine)**
   - Workflow discovery via `GET https://app.graydient.ai/api/v3/workflows` filtered to `supports_txt2img: true`
   - Hybrid render execution: `POST /api/v3/render` with `stream: true` SSE listener + automatic fallback polling via `GET /api/v3/render/{render_hash}` so long renders never drop

---

## 6. Frontend UI/UX Specification

Built to be **beautiful, simple, dark-mode-first, and modern** (Linear / Raycast aesthetic with zero clutter, customizable accent colors including Miguel's signature **Emerald Green** accent):

```text
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│ 🌍 Hogwarts AU (1991)   🕛 08:15  📅 02-Sep-1991  📍 Great Hall, Hogwarts 🏴󠁧󠁢󠁳󠁣󠁴󠁿    [⚙️ Prompts] │
│ 🍽️ Peckish   ⚡ Rested   🧼 Fresh   🚻 Fine   🔥 Unaroused   ❤️ Healthy          [🔌 APIs]    │
├────────────────────┬────────────────────────────────────────────────┬────────────────────┤
│ LEFT SIDEBAR       │ CENTER STAGE: SCENE & PROSE STREAM             │ RIGHT INSPECTOR    │
│                    │                                                │                    │
│ 🗺️ World Card      │ ┌────────────────────────────────────────────┐ │ 👥 Present NPCs (2)│
│  • Lore & Rules    │ │ 🖼️ LATEST SCENE RENDER (16:9 / 4:3)        │ │ ┌────────────────┐ │
│  • Knowledge Gates │ │    [Regenerate] [View 3D Visual State]     │ │ │ Daphne Greengr.│ │
│  • Story Summary   │ └────────────────────────────────────────────┘ │ │ 🎭 Faceclaim   │ │
│                    │                                                │ │ 👗 Outfit Lock │ │
│ 📊 Variables       │ 💬 Turn #14                                    │ │ 🧠 Memories(4) │ │
│  • Time Mode: Live │ The enchanted ceiling of the Great Hall...     │ └────────────────┘ │
│  • Vitals Ladders  │                                                │                    │
│  • Custom Vars     │   ▸ 💭 NPC Private Thoughts (2) [Collapsible]  │ 📡 Off-Screen (3)  │
│                    │   ▸ 📡 Off-Screen World Beats (3) [Collapsible]│  • Malfoy — Dorms  │
│ 🗃️ All NPCs (18)   │   ▸ 🎨 Turn Visual Lock Snapshot [Collapsible] │  • Snape — Dungeon │
│  • Present (2)     │                                                │                    │
│  • Off-Screen (16) │ ┌────────────────────────────────────────────┐ │ 📜 Event Timeline  │
│                    │ │ Type your action or multi-beat command...  │ │  • #124 (14:20)    │
│ ✍️ Author's Note   │ │ [Live Mode ▾]                     [Send ⏎] │ │  • #123 (14:10)    │
└────────────────────┴────────────────────────────────────────────────┴────────────────────┘
```

### Core UI Features
- **Top HUD Bar:** Live in-game clock, date, macro/micro location, and the 6 qualitative needs ladders (`🍽️⚡🧼🚻🔥❤️`) updated automatically every turn.
- **Center Prose Stream + Scene Canvas:** Clean typography optimized for long-form reading, inline or pinned latest scene render from fal/Comfy/Graydient, and collapsible drawers for `<thought>`, `<offscreen>`, and the raw `Visual Lock` block.
- **Right Inspector (Live World Inspector):**
  - **Present NPCs Tab:** Click any present NPC to inspect or edit their Bio, Faceclaim, full garment/accessory list, unconsolidated event counter (`1/2 events to next memory`), and their segregated 1st-person memories.
  - **Event & Memory Timeline:** Inspect every extracted `WorldEvent` and see which NPCs witnessed it and which `NPCMemory` entries were synthesized from it.
- **Prompt Studio Modal:** Visual drag-and-drop reordering and live Markdown editing for all 9 Context Slots + all Agent System Prompts, with live token counting (`cl100k_base` / `o200k_base`) and KV-cache boundary indicators.

---

## 7. Tech Stack & Repository Structure

- **Frontend:** Next.js 15 / React 19 + TypeScript + Tailwind CSS + Lucide Icons + Zustand (state)
- **Backend / Local Server:** Next.js Route Handlers / Fastify API + **SQLite (`better-sqlite3` / Drizzle ORM)** for fast, local, single-file persistence of Worlds, Sessions, NPCs, Events, Memories, and Renders (plus 1-click JSON export/import of World Cards and Save States).
- **Vector / Hybrid Memory Search:** Local SQLite FTS5 (BM25 keyword + tag matching) + optional lightweight embeddings via OpenRouter/NanoGPT for semantic NPC memory recall.

```text
worldforge/
├── PROJECT.md                        # This master architectural blueprint
├── README.md                         # Quickstart & overview
├── package.json                      # Monorepo / app manifest
├── prompts/                          # Editable default prompt templates
│   ├── 01-system-prompt.md           # Core simulation & behavior rules (zero output clutter)
│   ├── 09-post-history-prompt.md     # Visual Lock, Thought/Offscreen rules & Pre-Output Checklist
│   ├── agents/
│   │   ├── input-router-agent.md     # Input Pass 1: Intent, Location, Clothing & Tag extractor
│   │   ├── npc-keeper-agent.md       # Input Pass 2: Dynamic NPC CRUD & presence manager
│   │   ├── visual-agent.md           # Output Pass 2: 3D Scene + Character Visual Lock + txt2img
│   │   ├── variable-event-agent.md   # Output Pass 3: Clock, Ladders, Variables & Event extractor
│   │   └── memory-synthesizer.md     # 2-Event -> 1st-Person Subjective NPC Memory generator
├── schemas/                          # Strict JSON Schemas & TypeScript types
│   ├── world-card.schema.json
│   ├── npc.schema.json
│   ├── event-memory.schema.json
│   └── visual-state.schema.json
├── examples/                         # Ready-to-play starter World Cards
│   └── worlds/
│       ├── hogwarts-au-1991.world.json
│       └── worldline-zero-barreiro.world.json
└── src/                              # Core engine & provider modules
    ├── types/
    │   └── index.ts                  # Complete TypeScript data models
    ├── engine/
    │   ├── prompt-builder.ts         # Deterministic 9-slot context compiler
    │   ├── pipeline.ts               # 3-Pass Input + 3-Pass Output orchestrator
    │   └── memory-engine.ts          # 2-Event presence-gated NPC memory consolidator
    └── providers/
        ├── llm.ts                    # Native OpenRouter & NanoGPT client
        └── image.ts                  # Native fal.ai, Local ComfyUI & Graydient AI client
```

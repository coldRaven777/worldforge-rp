# WorldForge RP

A world-centric, multi-agent LLM roleplaying frontend built around **World Cards**, **dynamic on-the-fly NPCs with presence-gated 1st-person memories**, **autonomous variable & qualitative vitals tracking**, and **atomic 3D visual state tracking**.

See **[`PROJECT.md`](./PROJECT.md)** for the complete architectural blueprint, prompt stack order analysis, multi-agent input/output pipeline, and data schemas.

## Key Highlights
- **World Cards Instead of Character Cards**: Play in any universe (Harry Potter AU, Spider-Man, Naruto, original sci-fi/historical worlds) with custom tracked variables, qualitative needs ladders (`🍽️⚡🧼🚻🔥❤️`), and lore knowledge gates.
- **Presence-Gated Event & Memory Engine**:
  - Every turn extracts atomic `WorldEvent` entries tagged with `present_npcs` and `ingame_date`.
  - Every **2 events** an NPC witnesses automatically consolidate into a subjective **1st-person private memory** (`"I..."`) with emotional tags and datetime.
  - Strict Anti-Omniscience: NPCs only know memories they were physically present for.
- **Editable 9-Slot Prompt Stack**: Ordered from static KV-cached system/world layers at the top to live injected state, 3D Visual Lock, and Post-History instructions at the bottom.
- **Native LLM Support**: OpenRouter & NanoGPT (with per-agent model routing and prompt caching).
- **Native `txt2img` Support**: fal.ai, Local ComfyUI, and Graydient AI workflows.

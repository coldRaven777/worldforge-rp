# WorldForge RP

**A local-first roleplay studio for exploring entire worlds—not just one character at a time.** Build a World Card, bring in your lore, and play through a persistent setting with evolving characters, memories, timelines, and visual state.

WorldForge runs in your browser on your own computer. It can use an AI provider for live narration, or run its deterministic offline simulation without an AI key.

## What you can do

- **Create and replay worlds.** Define the setting, protagonist, opening scene, tracked variables, and starter cast. Keep reusable World Cards separate from individual chat sessions; branch or roll a session back to a saved turn.
- **Bring characters to life.** Add NPCs as the story introduces them. Track where they are, what they are doing, their private agendas, voice settings, appearance, and personal history.
- **Keep memories personal.** Events are associated with witnesses. NPC memories are consolidated from events they experienced rather than giving every character the full story.
- **Track the simulation.** Advance in-world time, record locations and custom variables, and update qualitative needs such as hunger, energy, hygiene, and health.
- **Use your lore.** Create lorebooks or import and export SillyTavern World Info JSON. Triggered entries can be included in the prompt for a turn.
- **Shape the output.** Edit the prompt templates, inspect the compiled context, and maintain persistent character visual details.
- **Connect optional providers.** Use OpenRouter or NanoGPT for text; fal.ai, Graydient AI, or a local ComfyUI server for images; and the available voice integrations for speech.

## Quick start

### Requirements

- Node.js **22.6 or newer** (Node’s built-in TypeScript stripping is used; no package installation is required).
- A modern desktop browser.

### Run it

```bash
git clone https://github.com/coldRaven777/worldforge-rp.git
cd worldforge-rp
npm start
```

Open **<http://127.0.0.1:4321>**. The server binds to loopback, so it is intended for use on this computer rather than as a network-hosted service. To restart the server automatically when files change during development, run `npm run dev` instead.

### First session

1. Open **Worlds** and create a World Card, or import one of the examples in [`examples/worlds`](./examples/worlds/).
2. Add a protagonist, opening scene, world rules, and any tracked variables or seed NPCs you want.
3. Start a roleplay session and submit an action in the chat composer. Use the time controls when you want to advance the simulation without a normal story turn.
4. Open **Lorebooks** to create a book or import SillyTavern World Info. Attach it to a World Card to make its entries available during play.

For live AI, open **Settings → API / Providers**, select OpenRouter or NanoGPT, enter a provider token and model, then save. Use **Test text connection** to send a short request (which may incur a small provider charge). Image and speech generation are optional and require their own provider configuration. The **Appearance** section lets you adjust text, panel/dialogue colors, emphasis, and interface scale; preferences stay in the current browser. Without a text-provider key, WorldForge uses its offline simulation mode.

## Your data and API keys

Worlds, sessions, lorebooks, provider settings, and local history are saved in `data/user-store.json`. Generated images and audio are stored under `public/generated/`. These are local files; back up the data file if you want to preserve your library. Keep it private: provider credentials are stored locally as part of the user settings and should never be committed or shared.

The repository ignores the user store, logs, environment files, and generated media by default. To use environment-based setup, set `OPENROUTER_API_KEY`, `NANOGPT_API_KEY`, or `GRAYDIENT_API_KEY` before starting the server. Provider tokens can also be entered through the app’s settings screen.

## Project map

```text
public/             Browser UI and static assets
src/types/          Shared domain models
src/engine/         Roleplay, prompt, time, memory, lorebook, and validation logic
src/providers/      LLM, image, and voice provider integrations
prompts/            Editable system, post-history, and agent prompts
schemas/            JSON schemas for world and event data
data/               Local user library (created at runtime; not committed)
tests/              Engine tests and isolated HTTP API end-to-end tests
docs/               Settings-screen product and UX specification
server.ts           Local HTTP server and application entry point
PROJECT.md          Detailed design notes, prompt architecture, and schemas
```

The engine and provider modules are kept separate from the browser UI and HTTP entry point so domain behavior can be tested without a live provider. [`PROJECT.md`](./PROJECT.md) contains the deeper architecture and data-model reference.

## Development and tests

```bash
npm run dev       # Start the local server with file watching
npm run test:unit # Engine and domain behavior tests
npm run test:api  # Start an isolated offline server and exercise the HTTP API
npm test          # Run all tests
```

The API test runner allocates a temporary local port and uses a clean, offline test boot. It does not use or modify your normal `data/user-store.json`.

## Example content

- [`examples/worlds/hogwarts-au-1991.world.json`](./examples/worlds/hogwarts-au-1991.world.json)
- [`examples/worlds/worldline-zero-barreiro.world.json`](./examples/worlds/worldline-zero-barreiro.world.json)
- [`examples/lorebooks/hogwarts-1991.lorebook.json`](./examples/lorebooks/hogwarts-1991.lorebook.json)

## Current project status

WorldForge is an actively developed local application. Provider-specific features require valid credentials or a running local service; behavior and output vary by provider. The offline mode is useful for exploring the interface and verifying core flows, but does not replace live model narration.

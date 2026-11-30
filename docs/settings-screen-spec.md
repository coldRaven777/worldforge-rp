# WorldForge Settings Screen — Product & UX Specification

**Status:** Draft for implementation planning
**Scope:** Consolidate provider configuration and appearance controls into one Settings center.
**Design direction:** Keep WorldForge’s dark, emerald-accented interface; use a compact, readable layout consistent with the existing panels and navigation.

## 1. Problem and goals

The app currently has separate **API & Voices** and **Settings** navigation items. Provider credentials and model settings live on one page, while the Settings page contains only Visual Novel textbox opacity/font size and the active world’s Author’s Note. Appearance controls are not persisted, and most UI colors are hard-coded rather than exposed as theme tokens.

The new Settings center should:

1. Put **API / Providers** and **Appearance** in one predictable place.
2. Let users tune text, surfaces, dialogue boxes, and emphasis colors, with an immediate preview.
3. Keep credentials private, provider-specific, and easy to test.
4. Persist appearance preferences across reloads without changing world/session data.
5. Remain usable with keyboard, screen readers, small screens, and high-contrast settings.

### Non-goals for the first pass

- Rebuilding the existing provider adapters or changing provider APIs.
- Replacing the existing session-specific simulation/prompt controls.
- Adding account sync or cloud-based preferences.
- Allowing arbitrary CSS, JavaScript, or prompt content through appearance controls.

## 2. Information architecture

Use one top-level **Settings** entry with three in-page sections. The requested first two sections are API / Providers and Appearance; a small Roleplay section preserves the existing session-specific Author’s Note control without mixing it into global preferences:

```text
Settings
├── API / Providers
│   ├── Text generation
│   ├── Image generation
│   └── Voice / speech
├── Appearance
│   ├── Theme and palette
│   ├── Text and dialogue
│   └── Preview
└── Roleplay
    └── Active-session Author’s Note
```

The current **API & Voices** navigation item should be consolidated into **Settings → API / Providers** to avoid duplicate destinations. Keep a stable in-page tab or sub-navigation state so re-rendering the page does not unexpectedly switch sections. On narrow screens, show the three sections as a compact tab row.

The Settings page header should show the selected section, a short explanation, and a clear saved/unsaved state. Do not add a global save button for unrelated world/session data.

### Proposed layout

```text
┌ Settings ───────────────────────────────────────────────────────────────┐
│ API / Providers      │  API / Providers                                 │
│ Appearance           │  Configure text, image, and speech services.     │
│                      │                                                  │
│                      │  Text generation       [Connected] [Test]        │
│                      │  Image generation      [Connected] [Test]        │
│                      │  Voice / speech        [Configured] [Test]       │
└──────────────────────┴──────────────────────────────────────────────────┘
```

## 3. API / Providers

Keep provider-specific controls grouped by capability, not by a single long numbered form.

### 3.1 Text generation

Support the current OpenRouter and NanoGPT integrations.

Fields and controls:

- Active provider selector.
- Model ID, with room for a future provider model picker.
- API key input: password type, masked status, explicit **Replace key** and **Remove key** actions.
- Live external generation toggle, with a plain-language explanation of offline behavior.
- Optional generation controls, if already supported by the provider adapter: temperature, output-token limit, and prompt-caching toggle.
- **Test connection** action using a tiny, fixed, non-sensitive prompt. Show provider, model, result, and elapsed time; never include the credential or full request headers in the UI/log.

Credential rules:

- Preserve separate keys per provider when switching providers.
- Never return secret values from API responses or populate a secret field with the real key. Show only “Key saved” and a masked placeholder.
- Make it clear that credentials are stored in the local user store and should not be shared or committed.
- Removing a key must be an explicit action with confirmation; replacing a key must not silently clear other providers’ keys.
- Do not include secret values in diagnostic logs, connection errors, or exportable appearance settings.

### 3.2 Image generation

Group current providers under Image generation:

- None / local SVG preview.
- Graydient AI.
- fal.ai.
- Local ComfyUI.

Show only controls relevant to the selected provider:

- Credential field where required.
- Workflow or endpoint selection.
- For Graydient, a **Fetch workflows** action and a clear source/result state (live account list vs curated fallback).
- For ComfyUI, endpoint URL and a connectivity test.
- A **Test connection** action should verify configuration without starting a billable render. Actual image generation should remain a separate, explicit action.

### 3.3 Voice / speech

Group narrator TTS provider and current auto-read preference here:

- Provider/engine selector.
- Endpoint or local service address where applicable.
- Auto-read scene toggle.
- **Test voice** action that speaks a short sample only after the user clicks it.
- Report “service reachable” separately from “sample played successfully.”

### 3.4 Connection states

Use text plus an icon/badge; never rely on color alone:

- Not configured.
- Saved, not tested.
- Connected (show last successful test time).
- Test failed (show concise status and a safe recovery hint).

Connection tests should not change the active provider or story state. Network errors should be actionable but must not expose credentials or raw authorization headers.

## 4. Appearance

Appearance should preview changes immediately and persist them for the current browser. Provide **Reset this section** and **Reset all appearance** actions with confirmation for the latter.

### 4.1 Theme and color controls

Initial presets:

- **WorldForge Emerald** — current dark background with emerald emphasis; default.
- **Graphite** — neutral dark surfaces with a subdued accent.
- **High Contrast** — stronger surface boundaries and text contrast.

The color editor should expose named roles rather than unlabelled swatches:

| Role | Affects |
|---|---|
| App background | Main page canvas and surrounding UI |
| Panel / card surface | Cards, side panels, settings groups |
| Dialog surface | Modal windows and confirmation dialogs |
| Dialog backdrop | Overlay behind modal windows |
| Input surface and border | Text fields, selects, and textareas |
| Primary text | Main headings and default body copy |
| Secondary text | Descriptions and supporting content |
| Muted text | Metadata, placeholders, and helper text |
| Emphasis / accent | Active navigation, links, selected states, and primary actions |
| Roleplay dialogue surface | Visual Novel textbox background |
| Roleplay dialogue text | Narrative/dialogue copy in the Visual Novel textbox |
| Speaker / emphasis text | Speaker names and explicitly highlighted UI text |
| Focus ring | Keyboard focus indicator |

Each color has a color picker and editable hex field. Validate hex input, provide a visible swatch, and offer per-role reset. Changes to the emphasis color must update all interactive accent states consistently.

Keep success, warning, and error colors as a separate semantic palette so changing the brand accent does not make statuses ambiguous. Offer a color-vision-safe/high-contrast preset rather than allowing those status roles to become indistinguishable.

### 4.2 Text and dialogue controls

- Preserve the existing Visual Novel textbox opacity setting.
- Preserve the existing dialogue font-size setting, but present it as a labeled slider with the current value and keyboard-adjustable steps.
- Add an optional global interface scale (recommended range: 90–125%) for users who need larger or denser controls.
- Add a readable line-width option for long narrative text if the existing layout can support it without clipping.
- Keep dialogue text color and dialogue surface color separate from general UI text/surfaces.

### 4.3 Live preview

Show a preview that includes, at minimum:

- A heading, body text, secondary text, and a link/button.
- A normal panel and an elevated dialog/modal.
- A short roleplay dialogue example with a speaker label.
- Focus, selected, hover, and disabled states.

Preview changes should not alter the active story, prompts, or provider settings.

### 4.4 Contrast and accessibility

- Show a contrast warning when a selected foreground/background pair is below WCAG AA for its text size (4.5:1 for normal text; 3:1 for large text and non-text UI boundaries where applicable).
- Do not block saving a custom theme, but make low-contrast pairs conspicuous and offer **Restore accessible color**.
- Provide keyboard operation for tabs, color inputs, sliders, reset controls, and preview state.
- Use visible focus rings; support reduced motion for any transitions.
- Never communicate status using color alone.

### 4.5 Persistence and implementation notes

- Store appearance preferences in browser-local storage under a versioned key (for example, `worldforge:appearance:v1`). They are presentation preferences, not world or session state.
- Apply theme roles as CSS custom properties on the document root. Existing variables such as `--accent`, `--accent-hover`, `--accent-subtle`, `--vn-box-opacity`, and `--vn-font-size` should map to the new token set during migration.
- Move hard-coded colors used by shared controls, cards, dialogs, links, and the Visual Novel textbox to semantic CSS tokens. Avoid direct color literals in new components.
- Load saved preferences before the first full render to prevent a flash of default colors.
- If stored values are missing or invalid, fall back to WorldForge Emerald without breaking the page.

## 5. Existing settings that need a clear home

- **Author’s Note / Director Steering** is world/session-specific, not a global appearance preference. Keep it with the active world/session controls or create a separate Roleplay Defaults area later. Do not place it inside Appearance.
- The current **API & Voices** page becomes the contents of **Settings → API / Providers**.
- The current Visual Novel opacity and dialogue font size become part of **Settings → Appearance → Text and dialogue**.

## 6. Additional settings recommended

Prioritize these after the two requested sections; avoid making the first release feel like an overwhelming control panel.

### High priority

1. **Reading & Accessibility:** interface scale, compact/comfortable spacing, reduced motion, and high-contrast mode.
2. **Chat behavior:** Enter-to-send vs Shift+Enter, auto-scroll behavior, and whether the composer clears after sending.
3. **Playback:** auto-read aloud, preferred voice, and audio volume. Keep the existing provider/endpoint controls under API / Providers.
4. **Data & privacy:** export/backup user data, restore backup, clear generated media, and explain where local data is stored. Confirm destructive actions.

### Later, if requested

5. **Roleplay defaults:** default time mode, preferred advance-time amount, default story text width, and optional auto-image generation.
6. **Diagnostics:** a privacy-safe connection summary and a shortcut to logs, with credentials and sensitive prompt content excluded.
7. **Keyboard shortcuts:** documented shortcuts for send, settings, inspector, and advancing time, with conflict handling.

## 7. Suggested delivery phases

### Phase 1 — Navigation and safety

- Consolidate API & Voices into Settings.
- Add API / Providers and Appearance navigation.
- Keep all current provider controls and their saved values working.
- Add explicit credential status and safe secret handling.

### Phase 2 — Theme tokens and persistence

- Introduce semantic CSS variables and migrate current UI colors.
- Persist the existing opacity/font-size controls.
- Add named color controls, presets, live preview, and reset.

### Phase 3 — Accessibility and recommended extras

- Add contrast checks, text scaling, reduced motion, and accessibility preset.
- Add chat behavior and data backup controls as separately scoped work.

## 8. Acceptance criteria

- A user can find both **API / Providers** and **Appearance** under a single Settings destination.
- Existing OpenRouter, NanoGPT, image, and voice settings survive the navigation/persistence migration.
- Switching the active LLM provider does not erase the inactive provider’s saved key.
- Secret values are never returned to the browser or shown in logs; the user can replace or remove a key intentionally.
- A connection test reports success/failure and does not create a story turn or trigger image generation.
- Color and dialogue controls update the full preview immediately and persist after reload.
- Reset restores the selected theme/defaults without changing world/session data.
- Color roles have clear names; contrast issues are reported; status indicators remain understandable without color.
- Keyboard and screen-reader users can reach and operate all controls.
- Layout remains usable at desktop and narrow viewport widths.

## Implementation status

The first implementation includes the consolidated Settings entry with **API / Providers**, **Appearance**, and a small **Roleplay** tab for the pre-existing active-session Author’s Note; browser-local theme persistence; Emerald, Graphite, and High Contrast presets; named color-role controls; interface zoom; live preview and contrast warnings with per-color reset and accessible restore; separate masked Graydient/fal.ai keys; explicit saved-key removal; and connection checks for text, Graydient discovery, loopback ComfyUI, and local Piper assets.

The text-provider connection test makes one short, eight-token-capped model request, may incur a small provider charge, and has a 15-second per-provider cooldown. Graydient workflow discovery uses one shared 8-second timeout across both endpoints. fal.ai rendering and Inworld voice playback are not launched by a connection test. Data backup/export, chat behavior controls, audio volume, and additional diagnostics remain follow-up settings rather than part of this implementation.

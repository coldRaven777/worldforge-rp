let appState = null;
let activeRightTab = "npcs";

async function api(path, method = "GET", body = null) {
  const opts = { method, headers: { "Content-Type": "application/json" } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(path, opts);
  if (!res.ok) {
    const err = await res.text();
    throw new Error(err);
  }
  return res.json();
}

function setStatus(msg) {
  const el = document.getElementById("statusToast");
  if (el) el.textContent = msg;
}

function speakTextWithVoiceConfig(text, voiceConfig, npcName = "Narrator") {
  const cfg = voiceConfig || { provider: "browser", voice_id: "default", pitch: 1.0, speed: 1.0 };
  setStatus(
    `🔊 Speaking (${npcName}) via [${cfg.provider.toUpperCase()} · voice="${cfg.voice_id}" · pitch=${cfg.pitch} · speed=${cfg.speed}]`
  );
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.pitch = Number(cfg.pitch || 1.0);
      utter.rate = Number(cfg.speed || 1.0);
      window.speechSynthesis.speak(utter);
    } catch {
      // ignore headless browser speech constraints
    }
  }
}

function renderAll() {
  if (!appState) return;
  const { world, npcs, events, chatHistory, availableWorlds, compiledPromptPreview } = appState;
  const v = world.tracked_variables;

  // 1. Top HUD
  const worldSel = document.getElementById("worldSelect");
  worldSel.innerHTML = availableWorlds
    .map(
      (w) =>
        `<option value="${w.id}" ${w.id === appState.activeWorldId ? "selected" : ""}>${w.name}</option>`
    )
    .join("");

  document.getElementById("hudClockDisplay").textContent = `🕛 ${v.ingame_datetime} (${v.day_of_week})`;
  document.getElementById("hudLocationDisplay").textContent = `📍 ${v.micro_location}, ${v.macro_location}`;

  const vitalsStrip = document.getElementById("vitalsStrip");
  vitalsStrip.innerHTML = [
    ["🍽️ Hunger", v.vitals.hunger],
    ["⚡ Energy", v.vitals.energy],
    ["🧼 Hygiene", v.vitals.hygiene],
    ["🚻 Bladder", v.vitals.bladder_bowel],
    ["🔥 Arousal", v.vitals.arousal],
    ["❤️ Health", v.vitals.health],
  ]
    .map(([k, val]) => `<span class="vital-pill">${k}: <strong>${val}</strong></span>`)
    .join("");

  // 2. Left Sidebar
  document.getElementById("protFaceclaimBadge").textContent = `🎭 ${world.protagonist.faceclaim}`;
  document.getElementById("protagonistSummary").innerHTML = `
    <div><strong>${world.protagonist.name}</strong> ("${world.protagonist.pov_anchor}") · Age ${world.protagonist.age}</div>
    <div>${world.protagonist.height_build}, ${world.protagonist.hair}, ${world.protagonist.eyes}</div>
  `;
  document.getElementById("protagonistGarmentsList").innerHTML = [
    ...world.protagonist.garments.map((g) => `<div class="small-muted">👕 ${g}</div>`),
    ...world.protagonist.accessories.map((a) => `<div class="small-muted">🕶️ ${a}</div>`),
  ].join("");

  document.getElementById("inputMicroLocation").value = v.micro_location;
  document.getElementById("selVitalHunger").value = v.vitals.hunger;
  document.getElementById("selVitalEnergy").value = v.vitals.energy;
  document.getElementById("selVitalHygiene").value = v.vitals.hygiene;
  document.getElementById("selVitalBladder").value = v.vitals.bladder_bowel;
  document.getElementById("customVarsBox").textContent = JSON.stringify(v.custom, null, 2);
  document.getElementById("textareaAuthorsNote").value = appState.authorsNote || "";

  const books = world.lorebooks || [];
  const totalEntries = books.reduce((acc, b) => acc + Object.keys(b.entries || {}).length, 0);
  const activeCount = (compiledPromptPreview?.activatedLorebookEntries || []).length;
  document.getElementById("leftLorebookSummary").innerHTML = `
    <div><strong>${books.length}</strong> Book(s) Attached · <strong>${totalEntries}</strong> Entries</div>
    <div style="color:var(--accent);margin-top:2px;">⚡ <strong>${activeCount}</strong> entry(s) active in current scan window</div>
  `;

  // 3. Center Stage: 3D Scene Render & Chat Stream
  const latestTurn = chatHistory.at(-1);
  const presentNpcs = npcs.filter((n) => n.location_state.is_present);
  const fallbackImg = latestTurn?.image_url || "";
  if (fallbackImg) {
    document.getElementById("sceneRenderImg").src = fallbackImg;
  } else {
    // Render initial scene banner via SVG data URI
    const initSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="320" viewBox="0 0 960 320">
      <rect width="960" height="320" fill="#0c1814"/>
      <text x="45" y="65" fill="#10b981" font-family="sans-serif" font-size="14" font-weight="bold">🌍 ${world.name}</text>
      <text x="45" y="100" fill="#ecfdf5" font-family="sans-serif" font-size="18" font-weight="bold">📍 ${v.micro_location} · 🕛 ${v.ingame_datetime}</text>
      <text x="45" y="140" fill="#94a3b8" font-family="sans-serif" font-size="13">🎭 Protagonist: ${world.protagonist.name} (face: ${world.protagonist.faceclaim}) | Present NPCs: ${
        presentNpcs.map((n) => `${n.name} (face: ${n.faceclaim})`).join(", ") || "None (Solo Scene)"
      }</text>
    </svg>`;
    document.getElementById("sceneRenderImg").src = `data:image/svg+xml;utf8,${encodeURIComponent(initSvg)}`;
  }

  document.getElementById("visualLockPreviewBox").textContent =
    latestTurn?.txt2img_prompt ||
    compiledPromptPreview?.postHistoryContext ||
    "Visual Lock ready.";

  const streamEl = document.getElementById("chatStreamContainer");
  const firstMsgHtml = `
    <div class="turn-card">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <span class="badge">🌍 Opening World Card Scene (Turn #0)</span>
        <span class="small-muted">${world.name}</span>
      </div>
      <div class="turn-prose">${world.first_message}</div>
    </div>
  `;

  const turnsHtml = chatHistory
    .map(
      (t) => `
      <div class="turn-card" data-turn-id="${t.turn_id}">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span class="badge">💬 Turn #${t.turn_id} (Branch: ${t.branch_id})</span>
          <div style="display:flex;gap:6px;">
            <button class="btn-speak-turn" data-turn-id="${t.turn_id}">🔊 Speak</button>
            <button class="btn-rollback-turn" data-target-turn="${t.turn_id - 1}" title="Rollback state, outfits, events & memories to before this turn">↩️ Rollback Before Turn #${t.turn_id}</button>
          </div>
        </div>
        <div class="turn-user"><strong>Player:</strong> ${t.user_input}</div>
        <div class="turn-prose">${t.assistant_prose}</div>
        ${
          t.npc_thoughts?.length
            ? `<details class="sub-drawer"><summary>💭 Present NPC Private Thoughts (${t.npc_thoughts.length}) — Firewall Protected</summary><div style="margin-top:6px;display:flex;flex-direction:column;gap:4px;">${t.npc_thoughts
                .map((th) => `<div class="small-muted">${th}</div>`)
                .join("")}</div></details>`
            : ""
        }
        ${
          t.offscreen_beats?.length
            ? `<details class="sub-drawer" open><summary>📡 Sequential Causal Off-Screen Simulation (${t.offscreen_beats.length})</summary><div style="margin-top:6px;display:flex;flex-direction:column;gap:4px;">${t.offscreen_beats
                .map((b) => `<div class="small-muted">${b}</div>`)
                .join("")}</div></details>`
            : ""
        }
      </div>
    `
    )
    .join("");

  streamEl.innerHTML = firstMsgHtml + turnsHtml;

  // Bind speak & rollback buttons
  streamEl.querySelectorAll(".btn-speak-turn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tid = Number(btn.getAttribute("data-turn-id"));
      const turn = chatHistory.find((x) => x.turn_id === tid);
      const leadNpc = presentNpcs[0];
      if (turn) {
        speakTextWithVoiceConfig(
          turn.assistant_prose,
          leadNpc?.voice_config,
          leadNpc?.name || "Narrator"
        );
      }
    });
  });

  streamEl.querySelectorAll(".btn-rollback-turn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const targetTurnId = Number(btn.getAttribute("data-target-turn"));
      appState = await api("/api/turn/rollback", "POST", { targetTurnId });
      setStatus(`↩️ Rolled back world state, outfits, events & memories to Turn #${targetTurnId}`);
      renderAll();
    });
  });

  // 4. Right Inspector
  renderRightInspector();
  renderModals();
}

function renderRightInspector() {
  const container = document.getElementById("rightTabContent");
  const { npcs, events, compiledPromptPreview, voicePresets } = appState;

  if (activeRightTab === "npcs") {
    container.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <span class="small-muted">Present: <strong>${npcs.filter((n) => n.location_state.is_present).length}</strong> · Off-Screen: <strong>${npcs.filter((n) => !n.location_state.is_present).length}</strong></span>
        <button id="btnQuickSpawnNpc" style="font-size:11px;padding:3px 8px;">+ Spawn Custom NPC</button>
      </div>
      ${npcs
        .map((npc) => {
          const vc = npc.voice_config || {
            provider: "edge",
            voice_id: "en-GB-SoniaNeural",
            pitch: 1.0,
            speed: 1.0,
          };
          return `
          <div class="card" data-npc-card="${npc.id}">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong>${npc.name} (${npc.age})</strong>
              <span class="badge ${npc.location_state.is_present ? "" : "badge-offscreen"}">
                ${npc.location_state.is_present ? "🟢 In Scene" : `📡 Off-Screen (${npc.location_state.current_location})`}
              </span>
            </div>
            <div class="small-muted">🎭 Faceclaim: <strong style="color:#34d399;">${npc.faceclaim}</strong> · Events Buffer: <strong>${npc.unconsolidated_event_ids.length}/2</strong> to next memory</div>
            <div class="small-muted">🎯 Private Agenda: ${npc.psychology.private_agenda}</div>

            <details class="sub-drawer">
              <summary>👗 Garments &amp; Accessories (${npc.visual_state.garments.length + npc.visual_state.accessories.length})</summary>
              <div style="margin-top:5px;display:flex;flex-direction:column;gap:3px;">
                ${npc.visual_state.garments.map((g) => `<div class="small-muted">• ${g}</div>`).join("")}
                ${npc.visual_state.accessories.map((a) => `<div class="small-muted">• [Accessory] ${a}</div>`).join("")}
              </div>
            </details>

            <details class="sub-drawer" open>
              <summary>🧠 Segregated 1st-Person Memories (${npc.memories.length})</summary>
              <div style="margin-top:5px;display:flex;flex-direction:column;gap:6px;">
                ${
                  npc.memories.length
                    ? npc.memories
                        .map(
                          (m) => `
                        <div style="background:#080e0c;padding:6px 8px;border-radius:6px;border:1px solid var(--border);">
                          <div style="font-size:10.5px;color:var(--accent);">[${m.datetime}] (Events: ${m.source_event_ids?.join(", ") || "paired"}) · Tags: ${m.tags.join(", ")}</div>
                          <div style="font-size:12px;color:#e2e8f0;margin-top:2px;">"${m.content}"</div>
                        </div>`
                        )
                        .join("")
                    : `<div class="small-muted">No consolidated memories yet (needs 2 witnessed events).</div>`
                }
              </div>
            </details>

            <details class="sub-drawer">
              <summary>🔊 Individual Voice Override (${vc.voice_id})</summary>
              <div style="margin-top:6px;display:flex;flex-direction:column;gap:6px;">
                <select class="npc-voice-select" data-npc-id="${npc.id}">
                  ${voicePresets
                    .map(
                      (vp) =>
                        `<option value="${vp.id}" data-provider="${vp.provider}" ${
                          vp.id === vc.voice_id ? "selected" : ""
                        }>${vp.label}</option>`
                    )
                    .join("")}
                </select>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
                  <label class="small-muted">Pitch: <input type="number" step="0.05" min="0.5" max="2.0" class="npc-voice-pitch" data-npc-id="${npc.id}" value="${vc.pitch ?? 1.0}" style="width:70px;"/></label>
                  <label class="small-muted">Speed: <input type="number" step="0.05" min="0.5" max="2.0" class="npc-voice-speed" data-npc-id="${npc.id}" value="${vc.speed ?? 1.0}" style="width:70px;"/></label>
                </div>
                <div style="display:flex;gap:6px;">
                  <button class="btn-save-npc-voice btn-primary" data-npc-id="${npc.id}">💾 Save Voice Override</button>
                  <button class="btn-test-npc-voice" data-npc-id="${npc.id}">🔊 Test Voice</button>
                </div>
              </div>
            </details>
          </div>
        `;
        })
        .join("")}
    `;

    const btnQuickSpawn = document.getElementById("btnQuickSpawnNpc");
    if (btnQuickSpawn) {
      btnQuickSpawn.addEventListener("click", async () => {
        appState = await api("/api/npc/create", "POST", {
          name: "Inês Carvalho",
          age: 27,
          gender: "female",
          ethnicity: "white Portuguese",
          faceclaim: "Ana de Armas",
          bio: "Marine signal technician working near the Barreiro ferry pier.",
          personality: "Curious, direct, calm under pressure",
          private_agenda: "Investigate the power surges along the south pier.",
          is_present: true,
        });
        setStatus("✨ Spawned persistent NPC 'Inês Carvalho' with locked Faceclaim & outfit!");
        renderAll();
      });
    }

    container.querySelectorAll(".btn-save-npc-voice").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const npcId = btn.getAttribute("data-npc-id");
        const sel = container.querySelector(`.npc-voice-select[data-npc-id="${npcId}"]`);
        const pitchEl = container.querySelector(`.npc-voice-pitch[data-npc-id="${npcId}"]`);
        const speedEl = container.querySelector(`.npc-voice-speed[data-npc-id="${npcId}"]`);
        const opt = sel.options[sel.selectedIndex];
        const res = await api("/api/npc/voice", "POST", {
          npcId,
          voiceConfig: {
            enabled: true,
            provider: opt.getAttribute("data-provider") || "edge",
            voice_id: sel.value,
            pitch: Number(pitchEl.value || 1.0),
            speed: Number(speedEl.value || 1.0),
          },
        });
        appState = res.state;
        setStatus(`🔊 Saved Individual Voice Override (${sel.value}) for ${res.npc.name}`);
        renderAll();
      });
    });

    container.querySelectorAll(".btn-test-npc-voice").forEach((btn) => {
      btn.addEventListener("click", () => {
        const npcId = btn.getAttribute("data-npc-id");
        const npc = npcs.find((n) => n.id === npcId);
        if (npc) {
          speakTextWithVoiceConfig(
            `Hello, I am ${npc.name}. My current goal is: ${npc.psychology.private_agenda}`,
            npc.voice_config,
            npc.name
          );
        }
      });
    });
    return;
  }

  if (activeRightTab === "diaries") {
    const allDiaries = npcs.flatMap((npc) =>
      (npc.diary_entries || []).map((d) => ({ npc, diary: d }))
    );
    container.innerHTML = `
      <div class="small-muted">1st-Person NPC Diaries synthesize both <strong>On-Screen</strong> and <strong>Off-Screen</strong> memories at the end of each day (or click <strong>🌙 Next Day (Diary)</strong> in the top bar).</div>
      ${
        allDiaries.length
          ? allDiaries
              .map(
                ({ npc, diary }) => `
              <div class="card">
                <div class="card-title">
                  <span>📔 ${npc.name} — ${diary.title}</span>
                  <span class="badge">${diary.ingame_date}</span>
                </div>
                <div class="small-muted">Mood: <strong>${diary.mood}</strong> · Faceclaim: ${npc.faceclaim}</div>
                <div style="font-size:13px;line-height:1.55;color:#f1f5f9;background:#080e0c;padding:10px;border-radius:6px;border:1px solid var(--border);">${diary.content}</div>
              </div>
            `
              )
              .join("")
          : `<div class="card"><div class="small-muted">No diary entries written yet today. Click <strong>🌙 Next Day (Diary)</strong> in the top HUD bar to advance past midnight and trigger end-of-day NPC Diary generation!</div></div>`
      }
    `;
    return;
  }

  if (activeRightTab === "events") {
    container.innerHTML = `
      <div class="small-muted">Atomic Events (On-Screen &amp; Sequential Causal Off-Screen). Every 2 events per NPC consolidate into a 1st-person memory.</div>
      ${
        events.length
          ? [...events]
              .reverse()
              .map(
                (ev) => `
              <div class="card">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <span class="badge ${ev.scope === "offscreen" ? "badge-offscreen" : ""}">
                    #${ev.id} · ${ev.scope.toUpperCase()} (${ev.event_type})
                  </span>
                  <span class="small-muted">${ev.ingame_date}</span>
                </div>
                <div style="font-size:12.5px;">${ev.content}</div>
                <div class="small-muted">Witnessed by: <strong>${ev.present_npcs.join(", ") || "Protagonist only"}</strong> ${
                  ev.previous_event_id ? `· 🔗 Builds on Event #${ev.previous_event_id}` : ""
                }</div>
              </div>
            `
              )
              .join("")
          : `<div class="card"><div class="small-muted">No events logged yet. Send a turn or advance time!</div></div>`
      }
    `;
    return;
  }

  if (activeRightTab === "prompt") {
    container.innerHTML = `
      <div class="card">
        <div class="card-title">
          <span>🔒 KV-Cached Static Prefix (Slots 1–3)</span>
          <span class="badge">~${compiledPromptPreview.estimatedCachedTokens} tok</span>
        </div>
        <div class="mono-pre">${compiledPromptPreview.cachedStaticPrefix}</div>
      </div>
      <div class="card">
        <div class="card-title">
          <span>🔄 Segregated NPCs &amp; Events (Slots 4–5)</span>
          <span class="badge">~${compiledPromptPreview.estimatedDynamicTokens} tok</span>
        </div>
        <div class="mono-pre">${compiledPromptPreview.dynamicContext}</div>
      </div>
      <div class="card">
        <div class="card-title">
          <span>🎯 Live State, 3D Visual Lock &amp; Post-History (Slots 7–9)</span>
        </div>
        <div class="mono-pre">${compiledPromptPreview.postHistoryContext}</div>
      </div>
    `;
  }
}

function renderModals() {
  if (!appState) return;
  const { editablePrompts, world } = appState;
  document.getElementById("editSystemPrompt").value = editablePrompts.systemPrompt || "";
  document.getElementById("editPostHistoryPrompt").value = editablePrompts.postHistoryPrompt || "";
  document.getElementById("editMemorySynthPrompt").value = editablePrompts.memorySynthesizer || "";

  const books = world.lorebooks || [];
  const entries = books.flatMap((b) => Object.values(b.entries || {}));
  const listEl = document.getElementById("lorebookEntriesList");
  listEl.innerHTML = entries
    .map(
      (e) => `
      <div style="background:#080e0c;border:1px solid var(--border);border-radius:8px;padding:8px 10px;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <strong>${e.constant ? "🔵 [Constant]" : "🟢 [Keyword]"} ${e.comment} (Order: ${e.order})</strong>
          <span class="badge">Keys: ${(e.key || []).join(", ")}</span>
        </div>
        <div class="small-muted" style="margin-top:4px;">${e.content}</div>
      </div>
    `
    )
    .join("");
}

// ============================================================================
// Event Listeners & Initialization
// ============================================================================
window.addEventListener("DOMContentLoaded", async () => {
  appState = await api("/api/state");
  renderAll();

  // Switch World
  document.getElementById("worldSelect").addEventListener("change", async (e) => {
    appState = await api("/api/world/switch", "POST", { worldId: e.target.value });
    setStatus(`🌍 Switched active World Card to "${appState.world.name}"`);
    renderAll();
  });

  // Send Turn
  async function submitTurn() {
    const inputEl = document.getElementById("chatInput");
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = "";
    setStatus("⏳ Running Pre-Turn Director → Chat Agent → Parallel Visual & Variable/Memory Agents...");
    const resp = await api("/api/turn", "POST", { userInput: text });
    appState = resp.state;
    const memCount = resp.result.generatedMemories?.length || 0;
    setStatus(
      `✅ Turn #${resp.result.turn.turn_id} complete (+${resp.result.elapsedMinutes}m) · ${
        resp.result.newEvents.length
      } Events logged · ${memCount} new 1st-person NPC Memory consolidated!`
    );
    renderAll();
  }

  document.getElementById("btnSendTurn").addEventListener("click", submitTurn);
  document.getElementById("chatInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitTurn();
    }
  });

  // Quick Prompt Chips
  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      document.getElementById("chatInput").value = chip.getAttribute("data-prompt");
    });
  });

  // Advance Time & Simulate World Buttons
  document.querySelectorAll(".btn-TimeAdv").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const minutes = Number(btn.getAttribute("data-minutes"));
      const label = btn.getAttribute("data-label");
      setStatus(`⏩ Advancing time (${label}) & simulating sequential off-screen world + diaries...`);
      const resp = await api("/api/time/advance", "POST", { minutes, label });
      appState = resp.state;
      const diaryCount = resp.result.generatedDiaries?.length || 0;
      setStatus(
        `⏩ Advanced ${label} · Clock: ${appState.world.tracked_variables.ingame_datetime}${
          diaryCount ? ` · 📔 ${diaryCount} NPC Diary Entries written!` : ""
        }`
      );
      renderAll();
    });
  });

  // Right Inspector Tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activeRightTab = btn.getAttribute("data-tab");
      renderRightInspector();
    });
  });

  // Save Variables & Author's Note
  document.getElementById("btnSaveVars").addEventListener("click", async () => {
    appState = await api("/api/world/update", "POST", {
      micro_location: document.getElementById("inputMicroLocation").value,
      vitals: {
        hunger: document.getElementById("selVitalHunger").value,
        energy: document.getElementById("selVitalEnergy").value,
        hygiene: document.getElementById("selVitalHygiene").value,
        bladder_bowel: document.getElementById("selVitalBladder").value,
      },
    });
    setStatus("📊 Updated World Variables & Qualitative Needs Ladders");
    renderAll();
  });

  document.getElementById("btnSaveAuthorsNote").addEventListener("click", async () => {
    appState = await api("/api/world/update", "POST", {
      authorsNote: document.getElementById("textareaAuthorsNote").value,
    });
    setStatus("✍️ Updated Author's Note (Slot #7)");
    renderAll();
  });

  // Modals Open/Close
  const openModal = (id) => document.getElementById(id).classList.add("open");
  const closeModal = (id) => document.getElementById(id).classList.remove("open");

  document.getElementById("btnOpenLorebookModal").addEventListener("click", () => openModal("modalLorebook"));
  document.getElementById("btnQuickOpenLorebook").addEventListener("click", () => openModal("modalLorebook"));
  document.getElementById("btnOpenPromptModal").addEventListener("click", () => openModal("modalPrompts"));
  document.getElementById("btnOpenProvidersModal").addEventListener("click", () => openModal("modalProviders"));
  document.getElementById("btnNewWorld").addEventListener("click", () => openModal("modalNewWorld"));

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.getAttribute("data-close-modal")));
  });

  // Lorebook Add Entry & Import JSON
  document.getElementById("btnAddLorebookEntry").addEventListener("click", async () => {
    const comment = document.getElementById("lbComment").value.trim();
    const key = document.getElementById("lbKeys").value.trim();
    const keysecondary = document.getElementById("lbSecondaryKeys").value.trim();
    const selectiveLogic = Number(document.getElementById("lbSelectiveLogic").value);
    const content = document.getElementById("lbContent").value.trim();
    const constant = document.getElementById("lbConstant").checked;
    if (!content) return;

    const resp = await api("/api/lorebook/entry", "POST", {
      comment,
      key,
      keysecondary,
      selectiveLogic,
      content,
      constant,
    });
    appState = resp.state;
    document.getElementById("lbComment").value = "";
    document.getElementById("lbKeys").value = "";
    document.getElementById("lbContent").value = "";
    setStatus(`📖 Added SillyTavern Lorebook Entry "${resp.entry.comment}"`);
    renderAll();
  });

  document.getElementById("btnImportLorebookJson").addEventListener("click", async () => {
    const raw = document.getElementById("lbImportJson").value.trim();
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const resp = await api("/api/lorebook/import", "POST", { lorebook: parsed });
    appState = resp.state;
    document.getElementById("lbImportJson").value = "";
    setStatus(`📥 Imported SillyTavern Lorebook "${resp.imported.name}"`);
    renderAll();
  });

  // Save Prompts
  document.getElementById("btnSavePrompts").addEventListener("click", async () => {
    appState = await api("/api/prompts/update", "POST", {
      systemPrompt: document.getElementById("editSystemPrompt").value,
      postHistoryPrompt: document.getElementById("editPostHistoryPrompt").value,
      memorySynthesizer: document.getElementById("editMemorySynthPrompt").value,
    });
    closeModal("modalPrompts");
    setStatus("⚙️ Updated Editable Prompt Templates");
    renderAll();
  });

  // Save Providers
  document.getElementById("btnSaveProviders").addEventListener("click", async () => {
    appState = await api("/api/providers/update", "POST", {
      useLiveLLM: document.getElementById("chkUseLiveLLM").checked,
      imageProviderType: document.getElementById("selImageProvider").value,
      chatAgent: {
        provider: document.getElementById("selLlmProvider").value,
        model: document.getElementById("inputChatModel").value,
        apiKey: document.getElementById("inputLlmApiKey").value,
      },
    });
    closeModal("modalProviders");
    setStatus("🔌 Updated LLM & Image Provider Settings");
    renderAll();
  });

  // Create New World Card
  document.getElementById("btnCreateWorldSubmit").addEventListener("click", async () => {
    appState = await api("/api/world/create", "POST", {
      name: document.getElementById("nwName").value,
      description: document.getElementById("nwDesc").value,
      world_rules: document.getElementById("nwRules").value,
      protagonist_name: document.getElementById("nwProtName").value,
      pov_anchor: document.getElementById("nwPovAnchor").value,
      protagonist_faceclaim: document.getElementById("nwFaceclaim").value,
      macro_location: document.getElementById("nwMacroLoc").value,
      micro_location: document.getElementById("nwMicroLoc").value,
      first_message: document.getElementById("nwFirstMsg").value,
    });
    closeModal("modalNewWorld");
    setStatus(`🌍 Created & launched new World Card "${appState.world.name}"`);
    renderAll();
  });
});

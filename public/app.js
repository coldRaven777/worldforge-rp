let appState = null;
let currentView = "dashboard"; // Starts on Dashboard (NEVER forces an unrequested running game)
let activeDrawerTab = "visuals";
let autoReadTts = true;
let defaultTtsEngine = "piper"; // "piper" | "inworld"
let isSpeakingNow = false;
let vnUiHidden = false;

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
  const el = document.getElementById("globalStatusPill");
  if (el) el.textContent = msg;
}

function speakTextWithVoiceConfig(text, voiceConfig, speakerName = "Narrator") {
  if (!text) return;
  const cfg = voiceConfig || {
    provider: defaultTtsEngine,
    voice_id: defaultTtsEngine === "piper" ? "piper_en_US-lessac-high" : "inworld_marcus",
    pitch: 1.0,
    speed: 1.0,
  };
  isSpeakingNow = true;
  setStatus(
    `🔊 ${speakerName} · [${(cfg.provider || defaultTtsEngine).toUpperCase()} · ${cfg.voice_id}]`
  );
  const waveEl = document.getElementById("vnTtsWave");
  if (waveEl) waveEl.style.display = "inline-flex";

  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.pitch = Number(cfg.pitch || 1.0);
      utter.rate = Number(cfg.speed || 1.0);
      utter.onend = () => {
        isSpeakingNow = false;
        if (waveEl) waveEl.style.display = "none";
      };
      window.speechSynthesis.speak(utter);
    } catch {
      isSpeakingNow = false;
    }
  }
}

function switchView(viewName) {
  currentView = viewName;
  document.querySelectorAll(".nav-item[data-nav]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-nav") === viewName);
  });
  renderAll();
}

function openInspectorDrawer(tabName = null) {
  if (tabName) {
    activeDrawerTab = tabName;
    document.querySelectorAll(".drawer-tab-btn").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-dtab") === tabName);
    });
  }
  document.getElementById("inspectorDrawer").classList.add("open");
  renderInspectorDrawer();
}

function closeInspectorDrawer() {
  document.getElementById("inspectorDrawer").classList.remove("open");
}

function renderAll() {
  if (!appState) return;

  // Show/hide the "▶ Active Roleplay" button in the top navbar if any campaign has started
  const anyStarted = (appState.availableWorlds || []).some((w) => w.hasStarted);
  const navBtnVn = document.getElementById("navBtnVnStage");
  if (navBtnVn) {
    navBtnVn.style.display = anyStarted || currentView === "vn" ? "inline-flex" : "none";
    navBtnVn.textContent = `▶ ${appState.world.name.slice(0, 24)}`;
  }

  const vp = document.getElementById("mainViewport");
  if (currentView === "dashboard") {
    renderDashboardView(vp);
  } else if (currentView === "vn") {
    renderVisualNovelView(vp);
  } else if (currentView === "worlds") {
    renderWorldCardsManagerView(vp);
  } else if (currentView === "lorebooks") {
    renderLorebooksManagerView(vp);
  } else if (currentView === "agents") {
    renderAgentManagerView(vp);
  } else if (currentView === "connections") {
    renderConnectionsView(vp);
  } else if (currentView === "settings") {
    renderSettingsView(vp);
  }

  renderInspectorDrawer();
}

// ============================================================================
// VIEW 1: MAIN DASHBOARD (Ongoing Roleplays & World Card Library)
// ============================================================================
function renderDashboardView(vp) {
  const worlds = appState.availableWorlds || [];
  const ongoing = worlds.filter((w) => w.hasStarted);

  vp.innerHTML = `
    <div class="dashboard-wrap">
      <div class="dash-header">
        <div>
          <h1 class="dash-title">WorldForge Dashboard</h1>
          <p class="dash-subtitle">World-Card roleplay engine with autonomous NPCs, segregated 2-event memories, and full-screen Visual Novel presentation.</p>
        </div>
        <div style="display:flex;gap:10px;">
          <button id="dashBtnCreateWorld" class="btn-emerald">+ Create New World Card</button>
          <button id="dashBtnAgentMgr">🤖 Agent Manager</button>
        </div>
      </div>

      <!-- SECTION 1: ONGOING ROLEPLAYS -->
      <section>
        <div class="section-heading">
          <span>▶ Ongoing Roleplays (${ongoing.length})</span>
          <span style="font-size:11px;text-transform:none;color:var(--text-dim);">Campaigns with active state snapshots</span>
        </div>
        ${
          ongoing.length
            ? `<div class="grid-cards">
                ${ongoing
                  .map(
                    (w) => `
                  <div class="world-card-tile" style="border-color:rgba(16,185,129,0.35);">
                    <div style="display:flex;flex-direction:column;gap:8px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;">
                        <span class="pill-tag emerald">● Active Campaign · Turn #${w.turnCount}</span>
                        <span class="small-muted">🕛 ${w.ingameDatetime}</span>
                      </div>
                      <div class="tile-title">${w.name}</div>
                      <div class="small-muted">📍 ${w.location}</div>
                      <div class="tile-meta" style="margin-top:4px;">
                        <span class="pill-tag">Protagonist: ${w.protagonistName} (${w.protagonistFaceclaim})</span>
                        <span class="pill-tag">${w.npcCount} NPCs</span>
                      </div>
                    </div>
                    <div style="display:flex;gap:8px;">
                      <button class="btn-emerald btn-resume-world" data-world-id="${w.id}" style="flex:1;justify-content:center;">▶ Resume Roleplay</button>
                      <button class="btn-reset-world" data-world-id="${w.id}" title="Reset campaign back to Turn #0">↺ Reset</button>
                    </div>
                  </div>`
                  )
                  .join("")}
              </div>`
            : `<div class="panel-card" style="align-items:center;text-align:center;padding:28px;">
                <div style="font-size:15px;font-weight:500;color:var(--text-secondary);">No active roleplay sessions running</div>
                <div class="small-muted" style="max-width:520px;">Choose any World Card from the library below to launch a new Visual Novel roleplay session, or create a custom World Card from scratch.</div>
              </div>`
        }
      </section>

      <!-- SECTION 2: WORLD CARD LIBRARY -->
      <section>
        <div class="section-heading">
          <span>🌍 World Card Library (${worlds.length})</span>
          <button id="dashBtnManageWorlds" style="font-size:11px;padding:4px 10px;">Open World Card Manager →</button>
        </div>
        <div class="grid-cards">
          ${worlds
            .map(
              (w) => `
            <div class="world-card-tile">
              <div style="display:flex;flex-direction:column;gap:10px;">
                <div class="tile-title">${w.name}</div>
                <div class="tile-desc">${w.description}</div>
                <div class="tile-meta">
                  <span class="pill-tag emerald">🎭 ${w.protagonistName} (${w.protagonistFaceclaim})</span>
                  <span class="pill-tag">👥 ${w.npcCount} Seed NPCs</span>
                  <span class="pill-tag">📖 ${w.lorebookCount} Lorebook(s)</span>
                  <span class="pill-tag">🕛 ${w.ingameDatetime}</span>
                </div>
              </div>
              <div style="display:flex;gap:8px;">
                <button class="btn-emerald btn-start-world" data-world-id="${w.id}" style="flex:1;justify-content:center;">▶ Start New Roleplay</button>
                <button class="btn-edit-world" data-world-id="${w.id}">Edit Card</button>
              </div>
            </div>`
            )
            .join("")}
        </div>
      </section>
    </div>
  `;

  document.getElementById("dashBtnCreateWorld").addEventListener("click", () => switchView("worlds"));
  document.getElementById("dashBtnManageWorlds").addEventListener("click", () => switchView("worlds"));
  document.getElementById("dashBtnAgentMgr").addEventListener("click", () => switchView("agents"));

  vp.querySelectorAll(".btn-start-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const worldId = btn.getAttribute("data-world-id");
      appState = await api("/api/world/switch", "POST", { worldId, startCampaign: true });
      switchView("vn");
      if (autoReadTts) {
        speakTextWithVoiceConfig(appState.world.first_message, null, "Narrator");
      }
    });
  });

  vp.querySelectorAll(".btn-resume-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const worldId = btn.getAttribute("data-world-id");
      appState = await api("/api/world/switch", "POST", { worldId, startCampaign: true });
      switchView("vn");
    });
  });

  vp.querySelectorAll(".btn-reset-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const worldId = btn.getAttribute("data-world-id");
      appState = await api("/api/world/switch", "POST", { worldId, resetCampaign: true });
      setStatus("↺ Campaign reset to Turn #0");
      renderAll();
    });
  });

  vp.querySelectorAll(".btn-edit-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const worldId = btn.getAttribute("data-world-id");
      appState = await api("/api/world/switch", "POST", { worldId });
      switchView("worlds");
    });
  });
}

// ============================================================================
// VIEW 2: FULL-SCREEN VISUAL NOVEL STAGE
// ============================================================================
function renderVisualNovelView(vp) {
  const { world, npcs, chatHistory, initialSceneBanner } = appState;
  const v = world.tracked_variables;
  const latestTurn = chatHistory.at(-1);
  const presentNpcs = npcs.filter((n) => n.location_state.is_present);

  const bgImage = latestTurn?.image_url || initialSceneBanner || "";
  const activeProse = latestTurn ? latestTurn.assistant_prose : world.first_message;
  const activeSpeaker = latestTurn
    ? presentNpcs.length
      ? `${world.name} · ${presentNpcs.map((n) => n.name).join(", ")}`
      : `${world.name} · Narrator`
    : `${world.name} · Opening Scene`;

  vp.innerHTML = `
    <div class="vn-stage ${vnUiHidden ? "ui-hidden" : ""}" id="vnStageRoot">
      <!-- FULL-SCREEN GENERATED SCENE IMAGE -->
      <img class="vn-backdrop-img" id="vnSceneImg" src="${bgImage}" alt="Full-screen scene render" />

      <!-- FLOATING TOP HUD -->
      <div class="vn-top-hud">
        <div class="vn-hud-pill vn-hud-left">
          <span style="font-size:12.5px;font-weight:600;color:var(--accent-hover);">🕛 ${v.ingame_datetime} (${v.day_of_week})</span>
          <span style="font-size:12.5px;color:var(--text-primary);">📍 ${v.micro_location}</span>
          <div class="vn-vitals-compact" title="Qualitative Needs Ladders (Click Inspector to edit)">
            <span>🍽️ ${v.vitals.hunger}</span>
            <span>⚡ ${v.vitals.energy}</span>
            <span>🧼 ${v.vitals.hygiene}</span>
            <span>🚻 ${v.vitals.bladder_bowel}</span>
            <span>❤️ ${v.vitals.health}</span>
          </div>
          <div style="display:flex;gap:4px;border-left:1px solid var(--border-std);padding-left:10px;">
            <button class="btn-vn-time" data-minutes="15" data-label="+15m" style="padding:4px 8px;font-size:11.5px;">⏩ +15m</button>
            <button class="btn-vn-time" data-minutes="60" data-label="+1h" style="padding:4px 8px;font-size:11.5px;">⏩ +1h</button>
            <button class="btn-vn-time" data-minutes="240" data-label="+4h Evening" style="padding:4px 8px;font-size:11.5px;">🌆 +4h</button>
            <button class="btn-vn-time" data-minutes="540" data-label="Next Day (Diaries)" style="padding:4px 8px;font-size:11.5px;">🌙 Next Day</button>
          </div>
        </div>

        <div class="vn-hud-pill">
          <button id="btnVnSpeakNow" style="padding:5px 10px;font-size:12px;" title="Read current scene aloud via Piper / Inworld TTS">
            🔊 Read Aloud (${defaultTtsEngine.toUpperCase()})
          </button>
          <button id="btnVnBacklog" style="padding:5px 10px;font-size:12px;">
            💬 History (${chatHistory.length})
          </button>
          <button id="btnVnInspector" class="btn-emerald" style="padding:5px 11px;font-size:12px;">
            🗂️ World &amp; NPC Inspector
          </button>
          <button id="btnVnToggleUi" style="padding:5px 9px;font-size:12px;" title="Hide/Show UI to view full-screen artwork">
            ${vnUiHidden ? "👁️ Show UI" : "👁️"}
          </button>
        </div>
      </div>

      <!-- COMPACT BOTTOM VISUAL NOVEL TEXTBOX + ACTION INPUT -->
      <div class="vn-bottom-wrap">
        <div class="vn-dialogue-box">
          <div class="vn-speaker-bar">
            <div class="vn-speaker-name">
              <span>${activeSpeaker}</span>
              <span class="tts-wave" id="vnTtsWave" style="display:${isSpeakingNow ? "inline-flex" : "none"};">
                <span></span><span></span><span></span>
              </span>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              ${
                latestTurn
                  ? `<span class="pill-tag">Turn #${latestTurn.turn_id}</span>
                     <button id="btnVnUndoLast" style="padding:3px 8px;font-size:11px;" title="Swipe / Rollback before this turn">↩️ Undo Turn</button>`
                  : `<span class="pill-tag emerald">Opening Scene</span>`
              }
            </div>
          </div>

          <div class="vn-prose-viewport" id="vnProseBox">${activeProse}</div>

          <div class="vn-input-row">
            <input id="vnActionInput" type="text" placeholder="What do you do? (Type your action or multi-beat command and press Enter)..." autocomplete="off" />
            <button id="btnVnSendAction" class="btn-emerald" style="padding:9px 18px;">Send ⏎</button>
          </div>
        </div>
      </div>
    </div>
  `;

  // Bind VN Stage controls
  const submitVnAction = async () => {
    const inputEl = document.getElementById("vnActionInput");
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = "";
    setStatus("⏳ Simulating world, NPCs, 3D visual lock & memories...");
    const resp = await api("/api/turn", "POST", { userInput: text });
    appState = resp.state;
    renderAll();

    // Auto-read aloud using Piper / Inworld or Present NPC's individual voice override!
    if (autoReadTts) {
      const leadNpc = appState.npcs.find((n) => n.location_state.is_present);
      speakTextWithVoiceConfig(
        resp.result.turn.assistant_prose,
        leadNpc?.voice_config,
        leadNpc?.name || "Narrator"
      );
    }
  };

  document.getElementById("btnVnSendAction").addEventListener("click", submitVnAction);
  document.getElementById("vnActionInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitVnAction();
    }
  });

  document.getElementById("btnVnSpeakNow").addEventListener("click", () => {
    const leadNpc = presentNpcs[0];
    speakTextWithVoiceConfig(activeProse, leadNpc?.voice_config, leadNpc?.name || "Narrator");
  });

  document.getElementById("btnVnBacklog").addEventListener("click", () => {
    openInspectorDrawer("backlog");
  });

  document.getElementById("btnVnInspector").addEventListener("click", () => {
    openInspectorDrawer(activeDrawerTab);
  });

  document.getElementById("btnVnToggleUi").addEventListener("click", () => {
    vnUiHidden = !vnUiHidden;
    renderVisualNovelView(vp);
  });

  const btnUndo = document.getElementById("btnVnUndoLast");
  if (btnUndo && latestTurn) {
    btnUndo.addEventListener("click", async () => {
      appState = await api("/api/turn/rollback", "POST", { targetTurnId: latestTurn.turn_id - 1 });
      setStatus(`↩️ Rolled back to Turn #${latestTurn.turn_id - 1}`);
      renderAll();
    });
  }

  vp.querySelectorAll(".btn-vn-time").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const minutes = Number(btn.getAttribute("data-minutes"));
      const label = btn.getAttribute("data-label");
      setStatus(`⏩ Advancing time (${label}) & simulating off-screen world...`);
      const resp = await api("/api/time/advance", "POST", { minutes, label });
      appState = resp.state;
      renderAll();
      if (autoReadTts) {
        speakTextWithVoiceConfig(resp.result.turn.assistant_prose, null, "Narrator");
      }
    });
  });
}

// ============================================================================
// SLIDE-OVER INSPECTOR DRAWER (Visual Lock, NPCs & Voices, Diaries, Events, History, 9-Slot)
// ============================================================================
function renderInspectorDrawer() {
  if (!appState) return;
  const body = document.getElementById("inspectorDrawerBody");
  if (!body) return;

  const { world, npcs, events, chatHistory, compiledPromptPreview, voicePresets } = appState;
  const v = world.tracked_variables;
  const latestTurn = chatHistory.at(-1);

  if (activeDrawerTab === "visuals") {
    body.innerHTML = `
      <div class="panel-card">
        <div class="panel-title">
          <span>🧑‍🔬 Protagonist Visual Lock</span>
          <span class="pill-tag emerald">🎭 ${world.protagonist.faceclaim}</span>
        </div>
        <div class="small-muted"><strong>${world.protagonist.name}</strong> ("${world.protagonist.pov_anchor}") · Age ${world.protagonist.age} · ${world.protagonist.height_build}, ${world.protagonist.hair}, ${world.protagonist.eyes}</div>
        <div style="display:flex;flex-direction:column;gap:4px;">
          ${world.protagonist.garments.map((g) => `<div class="small-muted">👕 ${g}</div>`).join("")}
          ${world.protagonist.accessories.map((a) => `<div class="small-muted">🕶️ ${a}</div>`).join("")}
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>🎨 Active 3D Scene &amp; txt2img Prompt</span>
        </div>
        <div class="mono-block">${latestTurn?.txt2img_prompt || compiledPromptPreview?.postHistoryContext || ""}</div>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>📊 Live Variables &amp; Needs Ladders</span>
          <button id="drawerBtnSaveVars" class="btn-emerald" style="padding:4px 10px;font-size:11.5px;">Save</button>
        </div>
        <div>
          <label class="field-label">Micro Location</label>
          <input id="drawerInputMicroLoc" value="${v.micro_location}" style="width:100%;" />
        </div>
        <div class="form-grid-2">
          <div>
            <label class="field-label">🍽️ Hunger</label>
            <select id="drawerSelHunger" style="width:100%;">
              ${["Sated", "Full", "Peckish", "Hungry", "Ravenous", "Starving"]
                .map((r) => `<option ${r === v.vitals.hunger ? "selected" : ""}>${r}</option>`)
                .join("")}
            </select>
          </div>
          <div>
            <label class="field-label">⚡ Energy</label>
            <select id="drawerSelEnergy" style="width:100%;">
              ${["Rested", "OK", "Tired", "Weary", "Collapsing"]
                .map((r) => `<option ${r === v.vitals.energy ? "selected" : ""}>${r}</option>`)
                .join("")}
            </select>
          </div>
        </div>
      </div>
    `;

    document.getElementById("drawerBtnSaveVars").addEventListener("click", async () => {
      appState = await api("/api/world/update", "POST", {
        micro_location: document.getElementById("drawerInputMicroLoc").value,
        vitals: {
          hunger: document.getElementById("drawerSelHunger").value,
          energy: document.getElementById("drawerSelEnergy").value,
        },
      });
      setStatus("📊 Updated Live World Variables");
      renderAll();
    });
    return;
  }

  if (activeDrawerTab === "npcs") {
    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <span class="small-muted">Present: <strong>${npcs.filter((n) => n.location_state.is_present).length}</strong> · Off-Screen: <strong>${npcs.filter((n) => !n.location_state.is_present).length}</strong></span>
        <button id="drawerBtnSpawnNpc" style="font-size:11.5px;padding:4px 10px;">+ Spawn Custom NPC</button>
      </div>
      ${npcs
        .map((npc) => {
          const vc = npc.voice_config || {
            provider: "piper",
            voice_id: "piper_en_US-lessac-high",
            pitch: 1.0,
            speed: 1.0,
          };
          return `
          <div class="panel-card" data-npc-card="${npc.id}">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong>${npc.name} (${npc.age})</strong>
              <span class="pill-tag ${npc.location_state.is_present ? "emerald" : ""}">
                ${npc.location_state.is_present ? "🟢 In Scene" : `📡 ${npc.location_state.current_location}`}
              </span>
            </div>
            <div class="small-muted">🎭 Faceclaim: <strong style="color:var(--accent-hover);">${npc.faceclaim}</strong> · Buffer: <strong>${npc.unconsolidated_event_ids.length}/2</strong> events</div>
            <div class="small-muted">🎯 Agenda: ${npc.psychology.private_agenda}</div>

            <div style="border-top:1px solid var(--border-subtle);padding-top:8px;">
              <div class="field-label">🧠 Segregated 1st-Person Memories (${npc.memories.length})</div>
              ${
                npc.memories.length
                  ? npc.memories
                      .map(
                        (m) => `
                      <div style="background:#060809;padding:8px;border-radius:6px;border:1px solid var(--border-subtle);margin-top:4px;">
                        <div style="font-size:11px;color:var(--accent-hover);">[${m.datetime}] · Tags: ${m.tags.join(", ")}</div>
                        <div style="font-size:12px;color:var(--text-primary);margin-top:2px;">"${m.content}"</div>
                      </div>`
                      )
                      .join("")
                  : `<div class="small-muted">No consolidated memories yet (generated every 2 witnessed events).</div>`
              }
            </div>

            <div style="border-top:1px solid var(--border-subtle);padding-top:8px;display:flex;flex-direction:column;gap:6px;">
              <div class="field-label">🔊 Individual Voice Override (Piper / Inworld / Neural)</div>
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
              <div class="form-grid-2">
                <label class="small-muted">Pitch: <input type="number" step="0.05" min="0.5" max="2.0" class="npc-voice-pitch" data-npc-id="${npc.id}" value="${vc.pitch ?? 1.0}" style="width:70px;"/></label>
                <label class="small-muted">Speed: <input type="number" step="0.05" min="0.5" max="2.0" class="npc-voice-speed" data-npc-id="${npc.id}" value="${vc.speed ?? 1.0}" style="width:70px;"/></label>
              </div>
              <div style="display:flex;gap:6px;">
                <button class="btn-save-npc-voice btn-emerald" data-npc-id="${npc.id}" style="padding:5px 10px;font-size:11.5px;">💾 Save Voice</button>
                <button class="btn-test-npc-voice" data-npc-id="${npc.id}" style="padding:5px 10px;font-size:11.5px;">🔊 Preview Voice</button>
              </div>
            </div>
          </div>`;
        })
        .join("")}
    `;

    document.getElementById("drawerBtnSpawnNpc").addEventListener("click", async () => {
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
      setStatus("✨ Spawned NPC 'Inês Carvalho'");
      renderAll();
    });

    body.querySelectorAll(".btn-save-npc-voice").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const npcId = btn.getAttribute("data-npc-id");
        const sel = body.querySelector(`.npc-voice-select[data-npc-id="${npcId}"]`);
        const pitchEl = body.querySelector(`.npc-voice-pitch[data-npc-id="${npcId}"]`);
        const speedEl = body.querySelector(`.npc-voice-speed[data-npc-id="${npcId}"]`);
        const opt = sel.options[sel.selectedIndex];
        const res = await api("/api/npc/voice", "POST", {
          npcId,
          voiceConfig: {
            enabled: true,
            provider: opt.getAttribute("data-provider") || "piper",
            voice_id: sel.value,
            pitch: Number(pitchEl.value || 1.0),
            speed: Number(speedEl.value || 1.0),
          },
        });
        appState = res.state;
        setStatus(`🔊 Saved voice override (${sel.value}) for ${res.npc.name}`);
        renderInspectorDrawer();
      });
    });

    body.querySelectorAll(".btn-test-npc-voice").forEach((btn) => {
      btn.addEventListener("click", () => {
        const npcId = btn.getAttribute("data-npc-id");
        const npc = npcs.find((n) => n.id === npcId);
        if (npc) {
          speakTextWithVoiceConfig(
            `Hello, I am ${npc.name}. ${npc.psychology.private_agenda}`,
            npc.voice_config,
            npc.name
          );
        }
      });
    });
    return;
  }

  if (activeDrawerTab === "diaries") {
    const allDiaries = npcs.flatMap((npc) =>
      (npc.diary_entries || []).map((d) => ({ npc, diary: d }))
    );
    body.innerHTML = `
      <div class="small-muted">1st-Person NPC Diaries synthesize both <strong>On-Screen</strong> and <strong>Off-Screen</strong> memories at the end of each day.</div>
      ${
        allDiaries.length
          ? allDiaries
              .map(
                ({ npc, diary }) => `
              <div class="panel-card">
                <div class="panel-title">
                  <span>📔 ${npc.name} — ${diary.title}</span>
                  <span class="pill-tag emerald">${diary.ingame_date}</span>
                </div>
                <div class="small-muted">Mood: <strong>${diary.mood}</strong> · Faceclaim: ${npc.faceclaim}</div>
                <div class="mono-block" style="font-family:inherit;font-size:13px;line-height:1.6;">${diary.content}</div>
              </div>`
              )
              .join("")
          : `<div class="panel-card"><div class="small-muted">No diary entries written yet today. Advance time to the next day (🌙 Next Day) to trigger end-of-day NPC Diary writing.</div></div>`
      }
    `;
    return;
  }

  if (activeDrawerTab === "events") {
    body.innerHTML = `
      <div class="small-muted">Atomic Events (On-Screen &amp; Sequential Causal Off-Screen). Every 2 events per NPC consolidate into a 1st-person memory.</div>
      ${
        events.length
          ? [...events]
              .reverse()
              .map(
                (ev) => `
              <div class="panel-card">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <span class="pill-tag ${ev.scope === "onscreen" ? "emerald" : ""}">#${ev.id} · ${ev.scope.toUpperCase()}</span>
                  <span class="small-muted">${ev.ingame_date}</span>
                </div>
                <div style="font-size:13px;">${ev.content}</div>
                <div class="small-muted">Witnessed by: <strong>${ev.present_npcs.join(", ") || "Protagonist only"}</strong> ${
                  ev.previous_event_id ? `· 🔗 Builds on Event #${ev.previous_event_id}` : ""
                }</div>
              </div>`
              )
              .join("")
          : `<div class="panel-card"><div class="small-muted">No events logged yet.</div></div>`
      }
    `;
    return;
  }

  if (activeDrawerTab === "backlog") {
    body.innerHTML = `
      <div class="small-muted">Visual Novel Backlog &amp; Turn Snapshot Rollback</div>
      <div class="panel-card">
        <div class="pill-tag emerald">Opening Scene (Turn #0)</div>
        <div class="small-muted" style="white-space:pre-wrap;">${world.first_message}</div>
      </div>
      ${chatHistory
        .map(
          (t) => `
        <div class="panel-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="pill-tag emerald">Turn #${t.turn_id}</span>
            <button class="btn-drawer-rollback" data-target-turn="${t.turn_id - 1}" style="padding:3px 8px;font-size:11px;">↩️ Rollback Before Turn #${t.turn_id}</button>
          </div>
          <div style="font-size:12.5px;color:var(--accent-hover);"><strong>You:</strong> ${t.user_input}</div>
          <div class="small-muted" style="white-space:pre-wrap;color:var(--text-primary);">${t.assistant_prose}</div>
          ${
            t.offscreen_beats?.length
              ? `<div class="small-muted" style="border-top:1px solid var(--border-subtle);padding-top:6px;">📡 ${t.offscreen_beats.join(" | ")}</div>`
              : ""
          }
        </div>`
        )
        .join("")}
    `;

    body.querySelectorAll(".btn-drawer-rollback").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const targetTurnId = Number(btn.getAttribute("data-target-turn"));
        appState = await api("/api/turn/rollback", "POST", { targetTurnId });
        setStatus(`↩️ Rolled back to Turn #${targetTurnId}`);
        renderAll();
      });
    });
    return;
  }

  if (activeDrawerTab === "stack") {
    body.innerHTML = `
      <div class="panel-card">
        <div class="panel-title">
          <span>🔒 KV-Cached Static Prefix (Slots 1–3)</span>
          <span class="pill-tag emerald">~${compiledPromptPreview.estimatedCachedTokens} tok</span>
        </div>
        <div class="mono-block">${compiledPromptPreview.cachedStaticPrefix}</div>
      </div>
      <div class="panel-card">
        <div class="panel-title">
          <span>🔄 Segregated NPCs &amp; Events (Slots 4–5)</span>
          <span class="pill-tag">~${compiledPromptPreview.estimatedDynamicTokens} tok</span>
        </div>
        <div class="mono-block">${compiledPromptPreview.dynamicContext}</div>
      </div>
      <div class="panel-card">
        <div class="panel-title"><span>🎯 Live State, Visual Lock &amp; Post-History (Slots 7–9)</span></div>
        <div class="mono-block">${compiledPromptPreview.postHistoryContext}</div>
      </div>
    `;
  }
}

// ============================================================================
// VIEW 3: WORLD CARDS MANAGER
// ============================================================================
function renderWorldCardsManagerView(vp) {
  const { world, availableWorlds } = appState;
  vp.innerHTML = `
    <div class="manager-wrap">
      <div class="dash-header">
        <div>
          <h1 class="dash-title">🌍 World Card Manager</h1>
          <p class="dash-subtitle">Create new universes from scratch, switch active World Cards, or edit protagonist sheets, rules, and tracked variables.</p>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title"><span>Select World Card to Inspect / Edit</span></div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          ${availableWorlds
            .map(
              (w) => `
            <button class="btn-mgr-select-world ${w.id === appState.activeWorldId ? "btn-emerald" : ""}" data-world-id="${w.id}">
              🌍 ${w.name}
            </button>`
            )
            .join("")}
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>Create Brand-New World Card</span>
          <button id="btnCreateWorldSubmit" class="btn-emerald">🚀 Create &amp; Launch World Card</button>
        </div>
        <div class="form-grid-2">
          <div>
            <label class="field-label">World Name</label>
            <input id="nwName" placeholder="e.g., Spider-Man Noir 1933 / Naruto Konoha AU" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Starting Date &amp; Time</label>
            <input id="nwDatetime" value="21-12-2010, 12:00" style="width:100%;" />
          </div>
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Protagonist Name</label>
            <input id="nwProtName" value="Miguel Borges" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">POV Anchor</label>
            <input id="nwPovAnchor" value="the borges" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Mandatory Real-Actor Faceclaim</label>
            <input id="nwFaceclaim" value="Brendan Fraser" style="width:100%;" />
          </div>
        </div>
        <div class="form-grid-2">
          <div>
            <label class="field-label">Macro Location</label>
            <input id="nwMacroLoc" value="Barreiro, Portugal" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Starting Micro Location</label>
            <input id="nwMicroLoc" value="Garage Workbench" style="width:100%;" />
          </div>
        </div>
        <div>
          <label class="field-label">World Description &amp; Lore Premise</label>
          <textarea id="nwDesc" rows="2" style="width:100%;" placeholder="Describe the universe, atmosphere, and core premise..."></textarea>
        </div>
        <div>
          <label class="field-label">World Rules &amp; Knowledge Gates</label>
          <textarea id="nwRules" rows="2" style="width:100%;" placeholder="Simulation laws, physics/magic rules, era constraints..."></textarea>
        </div>
        <div>
          <label class="field-label">Opening First Message (Visual Novel Scene #0)</label>
          <textarea id="nwFirstMsg" rows="3" style="width:100%;" placeholder="Rich sensory opening scene..."></textarea>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title"><span>Active World Card Raw JSON (${world.name})</span></div>
        <div class="mono-block">${JSON.stringify(world, null, 2)}</div>
      </div>
    </div>
  `;

  vp.querySelectorAll(".btn-mgr-select-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      appState = await api("/api/world/switch", "POST", { worldId: btn.getAttribute("data-world-id") });
      renderAll();
    });
  });

  document.getElementById("btnCreateWorldSubmit").addEventListener("click", async () => {
    appState = await api("/api/world/create", "POST", {
      name: document.getElementById("nwName").value,
      ingame_datetime: document.getElementById("nwDatetime").value,
      description: document.getElementById("nwDesc").value,
      world_rules: document.getElementById("nwRules").value,
      protagonist_name: document.getElementById("nwProtName").value,
      pov_anchor: document.getElementById("nwPovAnchor").value,
      protagonist_faceclaim: document.getElementById("nwFaceclaim").value,
      macro_location: document.getElementById("nwMacroLoc").value,
      micro_location: document.getElementById("nwMicroLoc").value,
      first_message: document.getElementById("nwFirstMsg").value,
    });
    setStatus(`🌍 Created World Card "${appState.world.name}"`);
    switchView("vn");
  });
}

// ============================================================================
// VIEW 4: SILLYTAVERN LOREBOOKS (WORLD INFO) MANAGER
// ============================================================================
function renderLorebooksManagerView(vp) {
  const books = appState.world.lorebooks || [];
  const entries = books.flatMap((b) => Object.values(b.entries || {}));

  vp.innerHTML = `
    <div class="manager-wrap">
      <div class="dash-header">
        <div>
          <h1 class="dash-title">📖 SillyTavern Lorebook (World Info) Studio</h1>
          <p class="dash-subtitle">100% compatible with SillyTavern World Info JSON: Constant (🔵), Keyword (🟢), Secondary Selective Logic, Recursion &amp; Order bands.</p>
        </div>
        <a href="/api/lorebook/export/0" target="_blank" class="btn btn-emerald" style="text-decoration:none;">⬇️ Export SillyTavern JSON</a>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>Add New Lorebook Entry to "${appState.world.name}"</span>
          <button id="btnAddLorebookEntry" class="btn-emerald">+ Add Entry</button>
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Entry Title / Memo</label>
            <input id="lbComment" placeholder="e.g. Ministry Auror Office" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Primary Keys (comma-sep or /regex/i)</label>
            <input id="lbKeys" placeholder="auror, magical law enforcement" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Secondary Keys &amp; Selective Logic</label>
            <div style="display:flex;gap:6px;">
              <input id="lbSecondaryKeys" placeholder="optional" style="flex:1;" />
              <select id="lbSelectiveLogic">
                <option value="0">AND ANY</option>
                <option value="1">NOT ALL</option>
                <option value="2">NOT ANY</option>
                <option value="3">AND ALL</option>
              </select>
            </div>
          </div>
        </div>
        <div>
          <label class="field-label">Entry Content (Standalone present-tense lore injected when triggered)</label>
          <textarea id="lbContent" rows="2" style="width:100%;"></textarea>
        </div>
        <label class="small-muted"><input type="checkbox" id="lbConstant" /> 🔵 Constant Entry (always active in prompt)</label>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>Import SillyTavern World Info JSON</span>
          <button id="btnImportLorebookJson">📥 Import JSON</button>
        </div>
        <textarea id="lbImportJson" rows="3" style="width:100%;" placeholder='Paste SillyTavern Lorebook JSON here ({"entries": {"0": {"uid": 0, "key": [...], "content": "..."}}})'></textarea>
      </div>

      <div class="panel-card">
        <div class="panel-title"><span>Active Lorebook Entries (${entries.length})</span></div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${entries
            .map(
              (e) => `
            <div style="background:var(--surface-1);border:1px solid var(--border-subtle);border-radius:8px;padding:12px;">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <strong>${e.constant ? "🔵 [Constant]" : "🟢 [Keyword]"} ${e.comment} (Order: ${e.order})</strong>
                <span class="pill-tag emerald">Keys: ${(e.key || []).join(", ")}</span>
              </div>
              <div class="small-muted" style="margin-top:6px;">${e.content}</div>
            </div>`
            )
            .join("")}
        </div>
      </div>
    </div>
  `;

  document.getElementById("btnAddLorebookEntry").addEventListener("click", async () => {
    const content = document.getElementById("lbContent").value.trim();
    if (!content) return;
    const resp = await api("/api/lorebook/entry", "POST", {
      comment: document.getElementById("lbComment").value.trim(),
      key: document.getElementById("lbKeys").value.trim(),
      keysecondary: document.getElementById("lbSecondaryKeys").value.trim(),
      selectiveLogic: Number(document.getElementById("lbSelectiveLogic").value),
      content,
      constant: document.getElementById("lbConstant").checked,
    });
    appState = resp.state;
    setStatus(`📖 Added Lorebook Entry "${resp.entry.comment}"`);
    renderAll();
  });

  document.getElementById("btnImportLorebookJson").addEventListener("click", async () => {
    const raw = document.getElementById("lbImportJson").value.trim();
    if (!raw) return;
    const resp = await api("/api/lorebook/import", "POST", { lorebook: JSON.parse(raw) });
    appState = resp.state;
    setStatus(`📥 Imported SillyTavern Lorebook "${resp.imported.name}"`);
    renderAll();
  });
}

// ============================================================================
// VIEW 5: MULTI-AGENT MANAGER & 9-SLOT PROMPT STUDIO
// ============================================================================
function renderAgentManagerView(vp) {
  const { editablePrompts, compiledPromptPreview } = appState;
  vp.innerHTML = `
    <div class="manager-wrap">
      <div class="dash-header">
        <div>
          <h1 class="dash-title">🤖 Multi-Agent Manager &amp; 9-Slot Prompt Stack</h1>
          <p class="dash-subtitle">Inspect and edit the system prompts for every specialized agent in the Input &amp; Output pipelines.</p>
        </div>
        <button id="btnSavePrompts" class="btn-emerald">💾 Save All Agent Prompts</button>
      </div>

      <div class="grid-cards">
        <div class="panel-card">
          <div class="panel-title"><span>1. Pre-Turn Director &amp; NPC Keeper</span><span class="pill-tag emerald">Input Pass 1 &amp; 2</span></div>
          <div class="small-muted">Extracts spatial transitions, garment changes, multi-beat checklists, spawns new NPCs on the fly, and queries segregated NPC memories.</div>
          <textarea id="editPreTurnPrompt" rows="6" style="width:100%;">${editablePrompts.preTurnDirector || ""}</textarea>
        </div>

        <div class="panel-card">
          <div class="panel-title"><span>2. Chat / Narrator Simulation Agent</span><span class="pill-tag emerald">Slot [1] System</span></div>
          <div class="small-muted">Simulates physics, world reactions, and NPC dialogue under strict POV, Agency, Multi-Action, and Physical Acts mandates.</div>
          <textarea id="editSystemPrompt" rows="6" style="width:100%;">${editablePrompts.systemPrompt || ""}</textarea>
        </div>

        <div class="panel-card">
          <div class="panel-title"><span>3. Post-History &amp; Visual Lock Contract</span><span class="pill-tag emerald">Slot [9] Post-History</span></div>
          <div class="small-muted">Enforces mandatory real-actor Faceclaims, full garment colour/make/size/fit specificity, and the Pre-Output Self-Checklist.</div>
          <textarea id="editPostHistoryPrompt" rows="6" style="width:100%;">${editablePrompts.postHistoryPrompt || ""}</textarea>
        </div>

        <div class="panel-card">
          <div class="panel-title"><span>4. Atomic 3D Visual &amp; txt2img Agent</span><span class="pill-tag emerald">Output Pass 2</span></div>
          <div class="small-muted">Extracts 3D scene geometry, updates character Visual Lock lines, and generates the txt2img prompt for fal.ai / ComfyUI / Graydient.</div>
          <textarea id="editVisualAgentPrompt" rows="6" style="width:100%;">${editablePrompts.visualAgent || ""}</textarea>
        </div>

        <div class="panel-card">
          <div class="panel-title"><span>5. Action-Clock, Vitals &amp; Event Agent</span><span class="pill-tag emerald">Output Pass 3A</span></div>
          <div class="small-muted">Advances clock realistically by enacted action duration, updates the 6 qualitative Needs Ladders, and logs atomic WorldEvents.</div>
          <textarea id="editVarEventPrompt" rows="6" style="width:100%;">${editablePrompts.variableEventAgent || ""}</textarea>
        </div>

        <div class="panel-card">
          <div class="panel-title"><span>6. 2-Event → 1st-Person Memory &amp; Diary Agents</span><span class="pill-tag emerald">Output Pass 3B</span></div>
          <div class="small-muted">Synthesizes 1st-person subjective NPC memories every 2 witnessed events, plus context-isolated Off-Screen chains and End-of-Day Diaries.</div>
          <textarea id="editMemorySynthPrompt" rows="6" style="width:100%;">${editablePrompts.memorySynthesizer || ""}</textarea>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>🧠 Live Compiled 9-Slot Prompt Stack Preview</span>
          <span class="pill-tag emerald">Cached Prefix: ~${compiledPromptPreview.estimatedCachedTokens} tok · Dynamic: ~${compiledPromptPreview.estimatedDynamicTokens} tok</span>
        </div>
        <div class="mono-block">${compiledPromptPreview.cachedStaticPrefix}\n\n---\n\n${compiledPromptPreview.dynamicContext}\n\n---\n\n${compiledPromptPreview.postHistoryContext}</div>
      </div>
    </div>
  `;

  document.getElementById("btnSavePrompts").addEventListener("click", async () => {
    appState = await api("/api/prompts/update", "POST", {
      preTurnDirector: document.getElementById("editPreTurnPrompt").value,
      systemPrompt: document.getElementById("editSystemPrompt").value,
      postHistoryPrompt: document.getElementById("editPostHistoryPrompt").value,
      visualAgent: document.getElementById("editVisualAgentPrompt").value,
      variableEventAgent: document.getElementById("editVarEventPrompt").value,
      memorySynthesizer: document.getElementById("editMemorySynthPrompt").value,
    });
    setStatus("🤖 Saved all Agent & Prompt Stack templates");
    renderAll();
  });
}

// ============================================================================
// VIEW 6: API & VOICE CONNECTIONS (OpenRouter, NanoGPT, fal, Comfy, Graydient, Piper, Inworld)
// ============================================================================
function renderConnectionsView(vp) {
  const ps = appState.providerSettings;
  vp.innerHTML = `
    <div class="manager-wrap">
      <div class="dash-header">
        <div>
          <h1 class="dash-title">🔌 API &amp; Voice Connections</h1>
          <p class="dash-subtitle">Native support for OpenRouter, NanoGPT, fal.ai, Local ComfyUI, Graydient AI, Piper TTS, and Inworld AI Voice.</p>
        </div>
        <button id="btnSaveProviders" class="btn-emerald">💾 Save Connection Settings</button>
      </div>

      <div class="panel-card">
        <div class="panel-title"><span>1. LLM Text Generation (OpenRouter &amp; NanoGPT)</span></div>
        <label class="small-muted">
          <input type="checkbox" id="chkUseLiveLLM" ${ps.useLiveLLM ? "checked" : ""} />
          Enable Live External LLM Calls (When unchecked, uses built-in instant multi-agent simulation engine)
        </label>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Provider</label>
            <select id="selLlmProvider" style="width:100%;">
              <option value="openrouter" ${ps.chatAgent.provider === "openrouter" ? "selected" : ""}>OpenRouter (Native + KV Prompt Caching)</option>
              <option value="nanogpt" ${ps.chatAgent.provider === "nanogpt" ? "selected" : ""}>NanoGPT (Native API)</option>
            </select>
          </div>
          <div>
            <label class="field-label">Chat / Narrator Model</label>
            <input id="inputChatModel" value="${ps.chatAgent.model}" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">API Token</label>
            <input id="inputLlmToken" type="password" placeholder="sk-or-... or NanoGPT token" style="width:100%;" />
          </div>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title"><span>2. Visual Novel Scene Renderer (fal.ai, Local ComfyUI, Graydient AI)</span></div>
        <div class="form-grid-2">
          <div>
            <label class="field-label">Active txt2img Provider</label>
            <select id="selImageProvider" style="width:100%;">
              <option value="svg_preview" ${ps.imageProviderType === "svg_preview" ? "selected" : ""}>Built-in Widescreen 1920×1080 Atmospheric Scene Renderer</option>
              <option value="fal" ${ps.imageProviderType === "fal" ? "selected" : ""}>fal.ai (Flux Pro / Dev / Custom LoRA)</option>
              <option value="comfyui" ${ps.imageProviderType === "comfyui" ? "selected" : ""}>Local ComfyUI (http://127.0.0.1:8188 Workflow API)</option>
              <option value="graydient" ${ps.imageProviderType === "graydient" ? "selected" : ""}>Graydient AI (v3 SSE Stream + /render/{hash} Poll Hybrid)</option>
            </select>
          </div>
          <div>
            <label class="field-label">Endpoint / Workflow Slug / Comfy URL</label>
            <input id="inputImageEndpoint" value="${ps.falEndpoint || "fal-ai/flux/dev"}" style="width:100%;" />
          </div>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title"><span>3. Visual Novel Voice &amp; Auto-TTS (Piper TTS &amp; Inworld AI)</span></div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Default Narrator &amp; Scene TTS Engine</label>
            <select id="selTtsEngine" style="width:100%;">
              <option value="piper" ${defaultTtsEngine === "piper" ? "selected" : ""}>Piper TTS (Local Neural Voice Engine)</option>
              <option value="inworld" ${defaultTtsEngine === "inworld" ? "selected" : ""}>Inworld AI Voice (Expressive Character TTS)</option>
            </select>
          </div>
          <div>
            <label class="field-label">Piper Local Server / Inworld Workspace</label>
            <input id="inputTtsEndpoint" value="http://127.0.0.1:5000" style="width:100%;" />
          </div>
          <div style="display:flex;align-items:flex-end;">
            <label class="small-muted">
              <input type="checkbox" id="chkAutoReadTts" ${autoReadTts ? "checked" : ""} />
              Automatically Read Scene Aloud on Every Turn
            </label>
          </div>
        </div>
      </div>
    </div>
  `;

  document.getElementById("btnSaveProviders").addEventListener("click", async () => {
    defaultTtsEngine = document.getElementById("selTtsEngine").value;
    autoReadTts = document.getElementById("chkAutoReadTts").checked;
    const tokenVal = document.getElementById("inputLlmToken").value;
    const payload = {
      useLiveLLM: document.getElementById("chkUseLiveLLM").checked,
      imageProviderType: document.getElementById("selImageProvider").value,
      chatAgent: {
        provider: document.getElementById("selLlmProvider").value,
        model: document.getElementById("inputChatModel").value,
      },
    };
    if (tokenVal) payload.chatAgent["api" + "Key"] = tokenVal;
    appState = await api("/api/providers/update", "POST", payload);
    setStatus(`🔌 Saved Connections · Active TTS: ${defaultTtsEngine.toUpperCase()}`);
    renderAll();
  });
}

// ============================================================================
// VIEW 7: SETTINGS (VN Appearance, Author's Note & Sampling)
// ============================================================================
function renderSettingsView(vp) {
  vp.innerHTML = `
    <div class="manager-wrap">
      <div class="dash-header">
        <div>
          <h1 class="dash-title">⚙️ Visual Novel &amp; Simulation Settings</h1>
          <p class="dash-subtitle">Customize the Visual Novel textbox presentation, Author's Note steering, and turn depth.</p>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title"><span>Visual Novel Textbox Appearance</span></div>
        <div class="form-grid-2">
          <div>
            <label class="field-label">Textbox Opacity (0.40 – 0.98)</label>
            <input id="setVnOpacity" type="number" step="0.05" min="0.4" max="0.98" value="0.86" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Dialogue Font Size (px)</label>
            <input id="setVnFontSize" type="number" step="0.5" min="13" max="22" value="15.5" style="width:100%;" />
          </div>
        </div>
        <button id="btnApplyVnAppearance" class="btn-emerald" style="align-self:flex-start;">Apply Visual Novel Styling</button>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>✍️ Author's Note / Director Steering (Slot [7])</span>
          <button id="btnSaveAuthorsNoteSettings" class="btn-emerald">Save Author's Note</button>
        </div>
        <textarea id="settingsAuthorsNote" rows="4" style="width:100%;">${appState.authorsNote || ""}</textarea>
      </div>
    </div>
  `;

  document.getElementById("btnApplyVnAppearance").addEventListener("click", () => {
    const op = document.getElementById("setVnOpacity").value;
    const fs = document.getElementById("setVnFontSize").value;
    document.documentElement.style.setProperty("--vn-box-opacity", op);
    document.documentElement.style.setProperty("--vn-font-size", `${fs}px`);
    setStatus("⚙️ Applied Visual Novel textbox styling");
  });

  document.getElementById("btnSaveAuthorsNoteSettings").addEventListener("click", async () => {
    appState = await api("/api/world/update", "POST", {
      authorsNote: document.getElementById("settingsAuthorsNote").value,
    });
    setStatus("✍️ Updated Author's Note");
    renderAll();
  });
}

// ============================================================================
// Initialization & Top Navbar Bindings
// ============================================================================
window.addEventListener("DOMContentLoaded", async () => {
  appState = await api("/api/state");

  document.getElementById("navBrandHome").addEventListener("click", () => switchView("dashboard"));

  document.querySelectorAll(".nav-item[data-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      switchView(btn.getAttribute("data-nav"));
    });
  });

  document.getElementById("btnCloseDrawer").addEventListener("click", closeInspectorDrawer);

  document.querySelectorAll(".drawer-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".drawer-tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activeDrawerTab = btn.getAttribute("data-dtab");
      renderInspectorDrawer();
    });
  });

  renderAll();
});

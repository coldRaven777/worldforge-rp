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

let activeAudioPlayer = null;
let eventSearchQuery = "";
let eventScopeFilter = "all"; // "all" | "onscreen" | "offscreen"
let eventRecentLimit = 10; // Show 10 most recent events by default so 100+ events never clutter the panel
let editingEventId = null;
let editingMemoryKey = null; // `${npcId}::${memoryId}`

function stopSpeakingAudio() {
  if (activeAudioPlayer) {
    try {
      activeAudioPlayer.pause();
      activeAudioPlayer.currentTime = 0;
    } catch {
      // ignore
    }
    activeAudioPlayer = null;
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }
  isSpeakingNow = false;
  const waveEl = document.getElementById("vnTtsWave");
  if (waveEl) waveEl.style.display = "none";
  const stopBtn = document.getElementById("btnVnStopMsg");
  if (stopBtn) stopBtn.style.display = "none";
}

async function speakTextWithVoiceConfig(text, voiceConfig, speakerName = "Narrator") {
  if (!text) return;
  stopSpeakingAudio();

  // Instantiate Audio synchronously on the user-gesture frame so async fetch never loses autoplay permission
  const audio = new Audio();
  activeAudioPlayer = audio;

  const cfg = voiceConfig || {
    provider: defaultTtsEngine,
    voice_id: defaultTtsEngine === "piper" ? "piper_en_US-lessac-high" : "inworld_marcus",
    pitch: 1.0,
    speed: 1.0,
  };

  isSpeakingNow = true;
  setStatus(`🔊 Synthesizing ${speakerName} via Local Piper Neural TTS (${cfg.voice_id})...`);
  const waveEl = document.getElementById("vnTtsWave");
  if (waveEl) waveEl.style.display = "inline-flex";
  const stopBtn = document.getElementById("btnVnStopMsg");
  if (stopBtn) stopBtn.style.display = "inline-flex";

  try {
    const resp = await api("/api/tts/speak", "POST", {
      text,
      voiceId: cfg.voice_id,
      speed: Number(cfg.speed || 1.0),
      pitch: Number(cfg.pitch || 1.0),
    });
    if (resp && resp.audioUrl) {
      setStatus(`🔊 Playing ${speakerName} · [Piper TTS · ${resp.voiceModel}]`);
      audio.src = resp.audioUrl;
      audio.onended = () => {
        isSpeakingNow = false;
        activeAudioPlayer = null;
        if (waveEl) waveEl.style.display = "none";
        if (stopBtn) stopBtn.style.display = "none";
      };
      audio.onerror = () => {
        isSpeakingNow = false;
        activeAudioPlayer = null;
        if (waveEl) waveEl.style.display = "none";
        if (stopBtn) stopBtn.style.display = "none";
      };
      await audio.play();
      return;
    }
  } catch (err) {
    console.error("Local Piper TTS synthesis error:", err);
    isSpeakingNow = false;
    if (waveEl) waveEl.style.display = "none";
    if (stopBtn) stopBtn.style.display = "none";
    setStatus(`🔇 Piper TTS error: ${err.message || err}`);
  }
}

function switchView(viewName, subMode = null) {
  currentView = viewName;
  if (viewName === "worlds") {
    worldCardsMode = subMode || "list";
  }
  document.querySelectorAll(".nav-item[data-nav]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-nav") === viewName);
  });
  const vp = document.getElementById("mainViewport");
  if (vp) vp.scrollTop = 0;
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
  const body = document.getElementById("inspectorDrawerBody");
  if (body) body.scrollTop = 0;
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
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                      <button class="btn-emerald btn-resume-world" data-world-id="${w.id}" style="flex:1;min-width:130px;justify-content:center;">▶ Resume</button>
                      <button class="btn-branch-world" data-world-id="${w.id}" title="Fork / Branch this roleplay at Turn #${w.turnCount}">🌿 Branch</button>
                      <button class="btn-start-fresh-world" data-world-id="${w.id}" title="Start a brand-new playthrough from Turn #0">➕ New Run</button>
                      <button class="btn-delete-rp-world" data-world-id="${w.id}" style="color:#f87171;" title="Delete this ongoing roleplay playthrough">🗑️ Delete Roleplay</button>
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
          <button id="dashBtnManageWorlds" style="font-size:11px;padding:4px 10px;">Open World Card Studio →</button>
        </div>
        ${
          worlds.length
            ? `<div class="grid-cards">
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
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                      <button class="btn-emerald btn-start-fresh-world" data-world-id="${w.id}" style="flex:1;min-width:140px;justify-content:center;">➕ Start New Roleplay</button>
                      <button class="btn-edit-world" data-world-id="${w.id}">✏️ Edit Card</button>
                    </div>
                  </div>`
                  )
                  .join("")}
              </div>`
            : `<div class="panel-card" style="align-items:center;text-align:center;padding:32px;">
                <div style="font-size:16px;font-weight:600;color:var(--text-primary);">Your World Card Library is empty</div>
                <div class="small-muted" style="max-width:540px;margin:6px 0 14px;">No pre-populated worlds are forced on you. Click below to open the World Card Studio and define your universe, tracked variables, and protagonist Visual Lock from scratch.</div>
                <button id="dashBtnEmptyCreateWorld" class="btn-emerald">+ Create Your First World Card</button>
              </div>`
        }
      </section>
    </div>
  `;

  document.getElementById("dashBtnCreateWorld").addEventListener("click", () => switchView("worlds", "create"));
  document.getElementById("dashBtnManageWorlds").addEventListener("click", () => switchView("worlds", "list"));
  document.getElementById("dashBtnAgentMgr").addEventListener("click", () => switchView("agents"));
  const btnEmptyCreate = document.getElementById("dashBtnEmptyCreateWorld");
  if (btnEmptyCreate) {
    btnEmptyCreate.addEventListener("click", () => switchView("worlds", "create"));
  }

  vp.querySelectorAll(".btn-start-fresh-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const worldId = btn.getAttribute("data-world-id");
      vnViewingTurnIndex = null;
      appState = await api("/api/roleplay/start-new", "POST", { worldId });
      setStatus(`➕ Started new roleplay "${appState.world.name}"`);
      switchView("vn");
    });
  });

  vp.querySelectorAll(".btn-resume-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const worldId = btn.getAttribute("data-world-id");
      vnViewingTurnIndex = null;
      appState = await api("/api/world/switch", "POST", { worldId, startCampaign: true });
      switchView("vn");
    });
  });

  vp.querySelectorAll(".btn-branch-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const worldId = btn.getAttribute("data-world-id");
      vnViewingTurnIndex = null;
      appState = await api("/api/roleplay/branch", "POST", { worldId });
      setStatus(`🌿 Branched roleplay into "${appState.world.name}"`);
      switchView("vn");
    });
  });

  vp.querySelectorAll(".btn-delete-rp-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const worldId = btn.getAttribute("data-world-id");
      appState = await api("/api/roleplay/delete", "POST", { worldId });
      setStatus("🗑️ Deleted ongoing roleplay playthrough");
      renderAll();
    });
  });

  vp.querySelectorAll(".btn-edit-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const worldId = btn.getAttribute("data-world-id");
      appState = await api("/api/world/switch", "POST", { worldId });
      switchView("worlds", "edit");
    });
  });
}

// ============================================================================
// VIEW 2: FULL-SCREEN VISUAL NOVEL STAGE
// ============================================================================
let vnViewingTurnIndex = null; // null = latest turn; 0 = Opening Scene; 1..N = Turn #1..N
let vnBoxHeight = 270; // Persisted resizable height (px) for the VN chat window
let vnBoxWidth = 1040; // Persisted resizable width (px) for the VN chat window
let activePromptModalTab = "full"; // "full" | "messages" | "withheld"

function openPromptInspectorModal(tab = "full") {
  activePromptModalTab = tab;
  const modal = document.getElementById("promptInspectorModal");
  if (!modal) return;
  modal.classList.add("open");
  document.querySelectorAll(".btn-pm-tab").forEach((b) => {
    b.classList.toggle("btn-emerald", b.getAttribute("data-pmtab") === activePromptModalTab);
  });
  renderPromptInspectorModalContent();
}

function closePromptInspectorModal() {
  const modal = document.getElementById("promptInspectorModal");
  if (modal) modal.classList.remove("open");
}

function renderPromptInspectorModalContent() {
  const body = document.getElementById("promptInspectorModalBody");
  if (!body || !appState) return;
  const cp = appState.compiledPromptPreview || {};
  const fullText =
    cp.fullConcatenatedContext ||
    `${cp.cachedStaticPrefix || ""}\n\n---\n\n${cp.dynamicContext || ""}\n\n---\n\n${cp.postHistoryContext || ""}`;
  const messages = cp.fullLlmMessages || [];
  const withheld = cp.withheldBreakdown || {};

  if (activePromptModalTab === "full") {
    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;background:var(--surface-1);padding:10px 14px;border-radius:8px;border:1px solid var(--border-std);flex-shrink:0;">
        <div>
          <strong style="color:var(--accent-hover);">Complete Context Payload Sent to Chat Agent LLM</strong>
          <span class="small-muted" style="margin-left:10px;">Slots [1–3] Static Prefix + Slots [4–5] Present NPCs &amp; Memories + Slot [6] Chat History + Slots [7–9] Input, Variables, Visual Lock &amp; Post-History</span>
        </div>
        <span class="pill-tag emerald">Total Context: ~${cp.totalEstimatedTokens || Math.ceil(fullText.length / 4)} tokens (${messages.length} messages)</span>
      </div>
      <pre style="margin:0;padding:18px;background:#060809;border:1px solid var(--border-std);border-radius:8px;font-family:'JetBrains Mono',monospace;font-size:12.5px;line-height:1.65;color:#e6edf3;white-space:pre-wrap;word-break:break-word;">${fullText.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>
    `;
    return;
  }

  if (activePromptModalTab === "messages") {
    body.innerHTML = `
      <div class="small-muted">Exact <code>messages</code> array sent to OpenRouter / NanoGPT Chat Completions API (${messages.length} messages in order):</div>
      ${messages
        .map(
          (m, idx) => `
        <div class="panel-card" style="border-left:3px solid ${
          m.role === "system" ? "#10b981" : m.role === "user" ? "#3b82f6" : "#f59e0b"
        };">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="pill-tag ${m.role === "system" ? "emerald" : ""}">Message #${idx + 1} · role: "${m.role}"</span>
            <span class="small-muted">${m.slotLabel || ""} (~${Math.ceil((m.content || "").length / 4)} tok)</span>
          </div>
          <pre style="margin:4px 0 0;padding:12px;background:#060809;border:1px solid var(--border-subtle);border-radius:6px;font-family:'JetBrains Mono',monospace;font-size:12px;line-height:1.55;color:#e6edf3;white-space:pre-wrap;word-break:break-word;">${(m.content || "").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>
        </div>`
        )
        .join("")}
    `;
    return;
  }

  if (activePromptModalTab === "withheld") {
    body.innerHTML = `
      <div class="panel-card" style="border-color:rgba(248,113,113,0.4);">
        <div class="panel-title">
          <span style="color:#f87171;">🚫 WITHHELD / NOT SENT TO LLM (Anti-Omniscience Segregation)</span>
        </div>
        <div class="small-muted">Everything below was actively <strong>excluded</strong> from the prompt sent to the LLM so the narrator and on-screen NPCs cannot read off-screen minds or know unseen events:</div>

        <div style="margin-top:8px;">
          <div class="field-label">🟣 Withheld Off-Screen NPCs (${(withheld.offscreenNpcsExcluded || []).length})</div>
          ${
            (withheld.offscreenNpcsExcluded || []).length
              ? withheld.offscreenNpcsExcluded
                  .map(
                    (n) => `<div style="background:var(--surface-1);padding:8px 10px;border-radius:6px;font-size:12.5px;margin-top:4px;border-left:3px solid #f87171;">
                      <strong>${n.name}</strong> (at ${n.location}) — ${n.privateMemoriesCount} private memory(s) &amp; agenda withheld.<br/>
                      <span class="small-muted">${n.reason}</span>
                    </div>`
                  )
                  .join("")
              : `<div class="small-muted">No off-screen NPCs currently withheld.</div>`
          }
        </div>

        <div style="margin-top:8px;">
          <div class="field-label">🟣 Withheld Off-Screen Events (${(withheld.offscreenEventsExcluded || []).length})</div>
          ${
            (withheld.offscreenEventsExcluded || []).length
              ? withheld.offscreenEventsExcluded
                  .map(
                    (e) => `<div style="background:var(--surface-1);padding:8px 10px;border-radius:6px;font-size:12.5px;margin-top:4px;border-left:3px solid #a855f7;">
                      <strong>Event #${e.id} (Turn #${e.turn_id} · ${e.location}):</strong> ${e.content}<br/>
                      <span class="small-muted">${e.reason}</span>
                    </div>`
                  )
                  .join("")
              : `<div class="small-muted">No off-screen events currently withheld.</div>`
          }
        </div>
      </div>
    `;
  }
}

let activeSocialNpcId = null;
let socialNpcMemSearch = "";
let editingNpcMemoryState = null; // { npcId, memoryId }
let editingDiaryState = null; // { npcId, diaryId }

function getDefaultNpcAvatarDataUrl(npc) {
  if (npc.avatar_url) return npc.avatar_url;
  const initials = (npc.name || "NP")
    .split(/\s+/)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  const hue =
    (npc.name || "NPC").split("").reduce((acc, c) => acc + c.charCodeAt(0) * 17, 0) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="hsl(${hue}, 48%, 22%)"/>
        <stop offset="100%" stop-color="hsl(${(hue + 40) % 360}, 55%, 10%)"/>
      </linearGradient>
    </defs>
    <rect width="160" height="160" rx="80" fill="url(#g)"/>
    <circle cx="80" cy="62" r="26" fill="rgba(255,255,255,0.16)" stroke="hsl(${hue}, 75%, 62%)" stroke-width="2"/>
    <path d="M34,146 C38,104 54,94 80,94 C106,94 122,104 126,146 Z" fill="rgba(255,255,255,0.14)" stroke="hsl(${hue}, 75%, 62%)" stroke-width="2"/>
    <text x="80" y="70" text-anchor="middle" fill="#ffffff" font-family="Inter, sans-serif" font-size="18" font-weight="700">${initials}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function openNpcSocialModal(initialNpcId = null) {
  const modal = document.getElementById("npcSocialModal");
  if (!modal || !appState) return;
  if (initialNpcId) {
    activeSocialNpcId = initialNpcId;
  } else if (!activeSocialNpcId || !appState.npcs.some((n) => n.id === activeSocialNpcId)) {
    activeSocialNpcId = appState.npcs[0]?.id || null;
  }
  modal.classList.add("open");
  renderNpcSocialModalContent();
}

function closeNpcSocialModal() {
  const modal = document.getElementById("npcSocialModal");
  if (modal) modal.classList.remove("open");
}

function renderNpcSocialModalContent() {
  const container = document.getElementById("npcSocialModalBody");
  const badge = document.getElementById("npcModalCountBadge");
  if (!container || !appState) return;

  const { npcs, world, characterVisualDescriptions, npcMemoryRankings, voicePresets } = appState;
  const v = world.tracked_variables;
  if (badge) {
    const presentCount = npcs.filter((n) => n.location_state.is_present).length;
    badge.textContent = `${npcs.length} Characters (${presentCount} In Scene · ${npcs.length - presentCount} Off-Screen)`;
  }

  if (!activeSocialNpcId && npcs.length > 0) {
    activeSocialNpcId = npcs[0].id;
  }
  const activeNpc = npcs.find((n) => n.id === activeSocialNpcId) || npcs[0] || null;

  const renderRosterItem = (npc) => {
    const isSel = activeNpc && npc.id === activeNpc.id;
    const avatarSrc = getDefaultNpcAvatarDataUrl(npc);
    const isPres = npc.location_state.is_present;
    return `
      <div class="npc-social-card-item ${isSel ? "active" : ""}" data-social-npc="${npc.id}">
        <img class="npc-avatar-thumb" src="${avatarSrc}" alt="${npc.name}" />
        <div style="min-width:0;flex:1;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <strong style="font-size:13px;color:var(--text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${npc.name}</strong>
            <span class="badge ${isPres ? "badge-emerald" : "badge-purple"}" style="font-size:10px;padding:1px 6px;">${isPres ? "🟢 Scene" : "🟣 Off"}</span>
          </div>
          <div class="small-muted" style="font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">🎭 ${npc.faceclaim} · ${npc.age}y</div>
          <div class="small-muted" style="font-size:11px;color:var(--text-muted);">🧠 ${npc.memories.length} mems · 📔 ${(npc.diary_entries || []).length} diaries</div>
        </div>
      </div>
    `;
  };

  let mainHtml = `<div class="small-muted" style="padding:30px;">No NPCs exist in this World Card yet. Click "+ Spawn New Character" on the left to add one.</div>`;

  if (activeNpc) {
    const avatarSrc = getDefaultNpcAvatarDataUrl(activeNpc);
    const detailedVisualLine =
      characterVisualDescriptions?.[activeNpc.id] ||
      buildClientDetailedVisualLine(activeNpc, v.micro_location);
    const rawHb = activeNpc.physical?.height_build || "";
    const hbParts = rawHb.split(",").map((s) => s.trim()).filter(Boolean);
    const qualHeight = hbParts[0] || "average height";
    const qualWeight = hbParts.slice(1).join(", ") || rawHb || "average build";

    const rankedMems = npcMemoryRankings?.[activeNpc.id] || activeNpc.memories.map((m) => ({
      memory: m,
      hybridScore: 1.0,
      cosineScore: 1.0,
      bm25Score: 1.0,
      isInjected: true,
    }));

    const qLower = socialNpcMemSearch.trim().toLowerCase();
    const filteredRankedMems = qLower
      ? rankedMems.filter(
          (r) =>
            r.memory.content.toLowerCase().includes(qLower) ||
            (r.memory.tags || []).some((t) => t.toLowerCase().includes(qLower)) ||
            (r.memory.datetime || "").toLowerCase().includes(qLower)
        )
      : rankedMems;

    const injectedCount = rankedMems.filter((r) => r.isInjected).length;
    const diaries = [...(activeNpc.diary_entries || [])].reverse();
    const vc = activeNpc.voice_config || {
      provider: "piper",
      voice_id: "piper_en_US-lessac-high",
      pitch: 1.0,
      speed: 1.0,
    };

    mainHtml = `
      <!-- SOCIAL PROFILE HEADER BANNER -->
      <div class="npc-profile-banner">
        <div style="display:flex;flex-direction:column;align-items:center;gap:8px;">
          <img class="npc-profile-avatar-large" src="${avatarSrc}" alt="${activeNpc.name}" />
          <div style="display:flex;gap:5px;">
            <label style="cursor:pointer;font-size:11px;padding:4px 8px;border-radius:6px;background:var(--surface-2);border:1px solid var(--border-strong);color:var(--text-primary);" title="Upload a custom image file for this character's avatar">
              📤 Upload
              <input type="file" id="socialAvatarFileInput" accept="image/*" style="display:none;" />
            </label>
            <button id="btnSocialGenAvatar" class="btn-emerald" style="font-size:11px;padding:4px 8px;" title="Generate character portrait using Graydient/fal/Comfy or stylized portrait">🎨 Generate</button>
          </div>
        </div>

        <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:8px;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">
            <div>
              <h2 style="margin:0;font-size:21px;font-weight:700;color:var(--text-primary);display:flex;align-items:center;gap:10px;">
                ${activeNpc.name}
                <span class="badge ${activeNpc.location_state.is_present ? "badge-emerald" : "badge-purple"}">
                  ${activeNpc.location_state.is_present ? "🟢 In Scene" : "🟣 Off-Screen"} · 📍 ${activeNpc.location_state.current_location}
                </span>
              </h2>
              <div style="font-size:13px;color:var(--accent-hover);margin-top:3px;">
                🎭 Portrayed by <strong>${activeNpc.faceclaim}</strong> · ${activeNpc.age} years old · ${activeNpc.gender}
              </div>
            </div>
            <button id="btnSocialPreviewVoice" style="font-size:12px;padding:5px 11px;">🔊 Speak Sample Line</button>
          </div>

          <div style="background:rgba(0,0,0,0.35);padding:10px 13px;border-radius:8px;border:1px solid var(--border);font-size:13px;line-height:1.5;">
            <div><strong>Bio:</strong> ${activeNpc.psychology.bio} ${activeNpc.psychology.personality || ""}</div>
            <div style="margin-top:5px;color:#fbbf24;"><strong>🎯 Private Agenda:</strong> ${activeNpc.psychology.private_agenda}</div>
          </div>
        </div>
      </div>

      <!-- SECTION 1: DETAILED TXT2IMG VISUAL DESCRIPTION & PHYSICAL ATTRIBUTES -->
      <div class="panel-card" style="gap:10px;">
        <div class="panel-title">
          <span>📸 Detailed txt2img Visual Description</span>
          <span class="badge badge-emerald">Locked 3D Scene &amp; Garment State</span>
        </div>
        <div class="mono" style="padding:11px 13px;border-radius:8px;background:rgba(16,185,129,0.07);border:1px solid rgba(16,185,129,0.28);font-size:12px;line-height:1.55;color:var(--text-primary);user-select:all;">${detailedVisualLine}</div>

        <div class="npc-attr-grid">
          <div class="npc-attr-cell"><span class="small-muted">Portrayed by:</span><br/><strong>${activeNpc.faceclaim}</strong></div>
          <div class="npc-attr-cell"><span class="small-muted">Skin Color:</span><br/><strong>${activeNpc.ethnicity || "fair skin"}</strong></div>
          <div class="npc-attr-cell"><span class="small-muted">Height:</span><br/><strong>${qualHeight}</strong></div>
          <div class="npc-attr-cell"><span class="small-muted">Weight/Build:</span><br/><strong>${qualWeight}</strong></div>
          <div class="npc-attr-cell"><span class="small-muted">Hair:</span><br/><strong>${activeNpc.physical?.hair || "natural"}</strong></div>
          <div class="npc-attr-cell"><span class="small-muted">Facial Features:</span><br/><strong>${activeNpc.physical?.facial_features || activeNpc.physical?.eyes || "distinctive"}</strong></div>
        </div>

        <div style="font-size:12.5px;background:var(--surface-1);padding:10px 12px;border-radius:8px;border:1px solid var(--border);">
          <div><strong>👗 Clothes (Size, Make, Color, Pattern, Fabric):</strong></div>
          <ul style="margin:4px 0 8px 18px;padding:0;">
            ${(activeNpc.visual_state?.garments || []).map((g) => `<li>${g}</li>`).join("") || "<li>None</li>"}
          </ul>
          <div><strong>🎒 Accessories:</strong> ${(activeNpc.visual_state?.accessories || []).join("; ") || "none"}</div>
          <div style="margin-top:4px;"><strong>📍 3D Position in Scene:</strong> ${activeNpc.visual_state?.current_position || "in scene"}</div>
        </div>
      </div>

      <!-- SECTION 2: HYBRID VECTOR + BM25 MEMORY BROWSER (TURN 10,000+ RECALL) -->
      <div class="panel-card" style="gap:10px;">
        <div class="panel-title">
          <span>🧠 Segregated Memory Browser (128-Dim Vector Cosine + Okapi BM25 Hybrid Search)</span>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="badge badge-emerald" title="Strictly Top 5-7 relevant memories are injected into Slot [4] to prevent context bloat">
              🎯 ${injectedCount} / ${activeNpc.memories.length} Injected (Top 5–7 Cap)
            </span>
            <button id="btnSocialAddMem" class="btn-emerald" style="font-size:11.5px;padding:4px 10px;">+ Add Memory</button>
          </div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <input id="socialMemSearchInput" value="${socialNpcMemSearch.replace(/"/g, "&quot;")}" placeholder="🔍 Semantic / keyword search across ${activeNpc.name}'s memories (scales to Turn 10,000+)..." style="flex:1;font-size:12.5px;" />
          ${socialNpcMemSearch ? `<button id="btnSocialClearMemSearch" style="font-size:11.5px;padding:5px 10px;">✕ Clear</button>` : ""}
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;max-height:310px;overflow-y:auto;padding-right:4px;">
          ${
            filteredRankedMems.length
              ? filteredRankedMems
                  .map((item) => {
                    const m = item.memory;
                    const isEditingThisMem =
                      editingNpcMemoryState &&
                      editingNpcMemoryState.npcId === activeNpc.id &&
                      editingNpcMemoryState.memoryId === m.id;
                    if (isEditingThisMem) {
                      return `
                        <div style="padding:10px;border-radius:8px;background:var(--surface-2);border:1px solid var(--accent);display:flex;flex-direction:column;gap:6px;">
                          <div class="form-grid-2">
                            <div>
                              <label class="field-label">Datetime</label>
                              <input class="social-edit-mem-dt" value="${(m.datetime || "").replace(/"/g, "&quot;")}" style="width:100%;font-size:12px;" />
                            </div>
                            <div>
                              <label class="field-label">Tags (comma-separated)</label>
                              <input class="social-edit-mem-tags" value="${(m.tags || []).join(", ").replace(/"/g, "&quot;")}" style="width:100%;font-size:12px;" />
                            </div>
                          </div>
                          <textarea class="social-edit-mem-content" rows="2" style="width:100%;font-size:12.5px;">${m.content}</textarea>
                          <div style="display:flex;gap:6px;">
                            <button class="btn-emerald btn-social-save-mem" data-mid="${m.id}" style="font-size:11.5px;padding:4px 10px;">💾 Save &amp; Re-Embed Vector</button>
                            <button class="btn-social-cancel-mem" style="font-size:11.5px;padding:4px 10px;">Cancel</button>
                          </div>
                        </div>
                      `;
                    }
                    return `
                      <div style="padding:10px 12px;border-radius:8px;background:var(--surface-1);border-left:3px solid ${item.isInjected ? "var(--accent)" : "#64748b"};border-top:1px solid var(--border);border-right:1px solid var(--border);border-bottom:1px solid var(--border);">
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
                          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                            <strong style="font-size:12px;color:var(--text-primary);">[${m.datetime}]</strong>
                            <span class="badge ${item.isInjected ? "badge-emerald" : ""}" style="font-size:10px;padding:1px 6px;">
                              ${item.isInjected ? "✅ INJECTED (Top 5–7)" : "🗄️ VECTOR ARCHIVE"}
                            </span>
                            <span class="mono small-muted" style="font-size:10.5px;">Hybrid: ${item.hybridScore} (Cos: ${item.cosineScore} · BM25: ${item.bm25Score})</span>
                          </div>
                          <div style="display:flex;gap:4px;">
                            <button class="btn-social-edit-mem" data-mid="${m.id}" style="padding:2px 7px;font-size:11px;">✏️ Edit</button>
                            <button class="btn-social-del-mem" data-mid="${m.id}" style="padding:2px 7px;font-size:11px;color:#f87171;">🗑️</button>
                          </div>
                        </div>
                        <div style="font-size:13px;line-height:1.48;color:var(--text-primary);">"${m.content}"</div>
                        <div class="small-muted" style="font-size:11px;margin-top:4px;">🏷️ Tags: ${(m.tags || []).join(", ")}</div>
                      </div>
                    `;
                  })
                  .join("")
              : `<div class="small-muted">No matching memories found.</div>`
          }
        </div>
      </div>

      <!-- SECTION 3: PERSONAL DIARY ENTRIES (GENERATE / EDIT / DELETE) -->
      <div class="panel-card" style="gap:10px;">
        <div class="panel-title">
          <span>📔 Personal 1st-Person Diary Entries (${diaries.length})</span>
          <button id="btnSocialGenerateDiary" class="btn-emerald" style="font-size:12px;padding:5px 12px;">✨ Generate New Diary Entry</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${
            diaries.length
              ? diaries
                  .map((d) => {
                    const isEditingDiary =
                      editingDiaryState &&
                      editingDiaryState.npcId === activeNpc.id &&
                      editingDiaryState.diaryId === d.id;
                    if (isEditingDiary) {
                      return `
                        <div style="padding:12px;border-radius:8px;background:var(--surface-2);border:1px solid var(--accent);display:flex;flex-direction:column;gap:8px;">
                          <div class="form-grid-3">
                            <div>
                              <label class="field-label">Diary Title</label>
                              <input class="social-edit-diary-title" value="${(d.title || "").replace(/"/g, "&quot;")}" style="width:100%;font-size:12px;" />
                            </div>
                            <div>
                              <label class="field-label">Mood</label>
                              <input class="social-edit-diary-mood" value="${(d.mood || "").replace(/"/g, "&quot;")}" style="width:100%;font-size:12px;" />
                            </div>
                            <div>
                              <label class="field-label">In-Game Date</label>
                              <input class="social-edit-diary-date" value="${(d.ingame_date || "").replace(/"/g, "&quot;")}" style="width:100%;font-size:12px;" />
                            </div>
                          </div>
                          <textarea class="social-edit-diary-content" rows="4" style="width:100%;font-size:12.5px;">${d.content}</textarea>
                          <div style="display:flex;gap:6px;">
                            <button class="btn-emerald btn-social-save-diary" data-did="${d.id}" style="font-size:11.5px;padding:4px 10px;">💾 Save Diary Entry</button>
                            <button class="btn-social-cancel-diary" style="font-size:11.5px;padding:4px 10px;">Cancel</button>
                          </div>
                        </div>
                      `;
                    }
                    return `
                      <div style="padding:12px 14px;border-radius:8px;background:var(--surface-1);border-left:3px solid #f59e0b;border-top:1px solid var(--border);border-right:1px solid var(--border);border-bottom:1px solid var(--border);">
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
                          <div>
                            <strong style="font-size:13.5px;color:var(--text-primary);">📖 ${d.title}</strong>
                            <span class="badge badge-amber" style="margin-left:6px;">Mood: ${d.mood}</span>
                            <span class="small-muted" style="margin-left:6px;">🕛 ${d.ingame_date}</span>
                          </div>
                          <div style="display:flex;gap:5px;">
                            <button class="btn-social-speak-diary" data-did="${d.id}" style="padding:3px 8px;font-size:11px;">🔊 Read</button>
                            <button class="btn-social-edit-diary" data-did="${d.id}" style="padding:3px 8px;font-size:11px;">✏️ Edit</button>
                            <button class="btn-social-del-diary" data-did="${d.id}" style="padding:3px 8px;font-size:11px;color:#f87171;">🗑️ Delete</button>
                          </div>
                        </div>
                        <div style="font-size:13px;line-height:1.55;font-style:italic;color:var(--text-primary);white-space:pre-wrap;">"${d.content}"</div>
                      </div>
                    `;
                  })
                  .join("")
              : `<div class="small-muted">No diary entries recorded for ${activeNpc.name} yet. Click "✨ Generate New Diary Entry" above to synthesize a 1st-person reflection from their memories.</div>`
          }
        </div>
      </div>

      <!-- SECTION 4: INDIVIDUAL PIPER / INWORLD VOICE CONFIG -->
      <div class="panel-card" style="gap:8px;">
        <div class="panel-title"><span>🔊 Individual Character Voice (Local Piper Neural TTS / Inworld)</span></div>
        <div style="display:grid;grid-template-columns:2fr 1fr 1fr auto;gap:8px;align-items:end;">
          <div>
            <label class="field-label">Voice Model</label>
            <select id="socialVoicePresetSel" style="width:100%;font-size:12px;">
              ${(voicePresets || [])
                .map(
                  (p) =>
                    `<option value="${p.id}" data-provider="${p.provider}" ${
                      vc.voice_id === p.id ? "selected" : ""
                    }>[${p.provider.toUpperCase()}] ${p.label}</option>`
                )
                .join("")}
            </select>
          </div>
          <div>
            <label class="field-label">Pitch</label>
            <input id="socialVoicePitch" type="number" step="0.05" min="0.5" max="1.5" value="${vc.pitch ?? 1.0}" style="width:100%;font-size:12px;" />
          </div>
          <div>
            <label class="field-label">Speed</label>
            <input id="socialVoiceSpeed" type="number" step="0.05" min="0.5" max="1.5" value="${vc.speed ?? 1.0}" style="width:100%;font-size:12px;" />
          </div>
          <button id="btnSocialSaveVoice" class="btn-emerald" style="font-size:12px;padding:6px 12px;">💾 Save Voice</button>
        </div>
      </div>
    `;
  }

  container.innerHTML = `
    <div class="npc-social-sidebar">
      <div style="padding:12px 14px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;">
        <strong style="font-size:12.5px;color:var(--text-secondary);text-transform:uppercase;letter-spacing:0.05em;">Character Directory</strong>
        <button id="btnSocialSpawnNpc" class="btn-emerald" style="font-size:11px;padding:3px 8px;">+ New NPC</button>
      </div>
      <div class="npc-social-roster">
        ${npcs.map(renderRosterItem).join("")}
      </div>
    </div>
    <div class="npc-social-main">
      ${mainHtml}
    </div>
  `;

  // Bind sidebar roster clicks
  container.querySelectorAll(".npc-social-card-item[data-social-npc]").forEach((el) => {
    el.addEventListener("click", () => {
      activeSocialNpcId = el.getAttribute("data-social-npc");
      editingNpcMemoryState = null;
      editingDiaryState = null;
      renderNpcSocialModalContent();
    });
  });

  // Bind Spawn New NPC
  const btnSpawn = document.getElementById("btnSocialSpawnNpc");
  if (btnSpawn) {
    btnSpawn.addEventListener("click", async () => {
      const name = prompt("Enter New Character Full Name:", "Sirius Black");
      if (!name) return;
      const faceclaim = prompt("Enter Mandatory Real Actor Faceclaim:", "Gary Oldman") || "Gary Oldman";
      appState = await api("/api/npc/crud", "POST", {
        action: "create",
        npc: {
          name,
          age: 31,
          gender: "male",
          faceclaim,
          location_state: {
            current_location: appState.world.tracked_variables.micro_location,
            is_present: true,
          },
        },
      });
      activeSocialNpcId = appState.npcs.at(-1)?.id || activeSocialNpcId;
      renderAll();
      renderNpcSocialModalContent();
    });
  }

  if (!activeNpc) return;

  // Bind Avatar Upload
  const fileInput = document.getElementById("socialAvatarFileInput");
  if (fileInput) {
    fileInput.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const resp = await api("/api/npc/avatar", "POST", {
          npcId: activeNpc.id,
          dataUrl: reader.result,
        });
        appState = resp.state;
        setStatus(`📸 Updated profile picture for ${activeNpc.name}`);
        renderAll();
        renderNpcSocialModalContent();
      };
      reader.readAsDataURL(file);
    });
  }

  // Bind Avatar Generation
  const btnGenAvatar = document.getElementById("btnSocialGenAvatar");
  if (btnGenAvatar) {
    btnGenAvatar.addEventListener("click", async () => {
      btnGenAvatar.textContent = "⏳ Rendering...";
      const resp = await api("/api/npc/avatar", "POST", { npcId: activeNpc.id });
      appState = resp.state;
      setStatus(`🎨 Generated profile portrait for ${activeNpc.name} (${resp.usedProvider})`);
      renderAll();
      renderNpcSocialModalContent();
    });
  }

  // Bind Speak Sample Line
  const btnPreviewVoice = document.getElementById("btnSocialPreviewVoice");
  if (btnPreviewVoice) {
    btnPreviewVoice.addEventListener("click", () => {
      speakTextWithVoiceConfig(
        `Hello, I am ${activeNpc.name}. ${activeNpc.psychology.private_agenda}`,
        activeNpc.voice_config,
        activeNpc.name
      );
    });
  }

  // Bind Memory Search
  const memSearchInput = document.getElementById("socialMemSearchInput");
  if (memSearchInput) {
    memSearchInput.addEventListener("input", (e) => {
      socialNpcMemSearch = e.target.value;
      renderNpcSocialModalContent();
      const el = document.getElementById("socialMemSearchInput");
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }
  const btnClearMemSearch = document.getElementById("btnSocialClearMemSearch");
  if (btnClearMemSearch) {
    btnClearMemSearch.addEventListener("click", () => {
      socialNpcMemSearch = "";
      renderNpcSocialModalContent();
    });
  }

  // Bind Add Memory
  const btnAddMem = document.getElementById("btnSocialAddMem");
  if (btnAddMem) {
    btnAddMem.addEventListener("click", async () => {
      const content = prompt(`New 1st-person memory for ${activeNpc.name}:`);
      if (!content || !content.trim()) return;
      const tags = prompt("Memory tags (comma-separated):", `${appState.world.protagonist.name}, ${appState.world.tracked_variables.micro_location}`) || "memory";
      appState = await api("/api/npc/memory/add", "POST", {
        npcId: activeNpc.id,
        content: content.trim(),
        tags_text: tags,
      });
      setStatus(`🧠 Added & vectorized new memory for ${activeNpc.name}`);
      renderAll();
      renderNpcSocialModalContent();
    });
  }

  // Bind Edit/Save/Delete Memory
  container.querySelectorAll(".btn-social-edit-mem").forEach((btn) => {
    btn.addEventListener("click", () => {
      editingNpcMemoryState = {
        npcId: activeNpc.id,
        memoryId: Number(btn.getAttribute("data-mid")),
      };
      renderNpcSocialModalContent();
    });
  });
  container.querySelectorAll(".btn-social-cancel-mem").forEach((btn) => {
    btn.addEventListener("click", () => {
      editingNpcMemoryState = null;
      renderNpcSocialModalContent();
    });
  });
  container.querySelectorAll(".btn-social-save-mem").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const mid = Number(btn.getAttribute("data-mid"));
      const dt = container.querySelector(".social-edit-mem-dt")?.value || "";
      const tags = container.querySelector(".social-edit-mem-tags")?.value || "";
      const content = container.querySelector(".social-edit-mem-content")?.value || "";
      appState = await api("/api/npc/memory/update", "POST", {
        npcId: activeNpc.id,
        memoryId: mid,
        datetime: dt,
        tags_text: tags,
        content,
      });
      editingNpcMemoryState = null;
      setStatus(`💾 Updated & re-embedded memory #${mid}`);
      renderAll();
      renderNpcSocialModalContent();
    });
  });
  container.querySelectorAll(".btn-social-del-mem").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const mid = Number(btn.getAttribute("data-mid"));
      appState = await api("/api/npc/memory/delete", "POST", {
        npcId: activeNpc.id,
        memoryId: mid,
      });
      setStatus(`🗑️ Deleted memory #${mid}`);
      renderAll();
      renderNpcSocialModalContent();
    });
  });

  // Bind Generate / Edit / Delete Diary Entry
  const btnGenDiary = document.getElementById("btnSocialGenerateDiary");
  if (btnGenDiary) {
    btnGenDiary.addEventListener("click", async () => {
      btnGenDiary.textContent = "⏳ Writing 1st-Person Diary...";
      btnGenDiary.disabled = true;
      appState = await api("/api/npc/diary/generate", "POST", { npcId: activeNpc.id });
      setStatus(`📔 Generated new 1st-person diary entry for ${activeNpc.name}`);
      renderAll();
      renderNpcSocialModalContent();
    });
  }

  container.querySelectorAll(".btn-social-speak-diary").forEach((btn) => {
    btn.addEventListener("click", () => {
      const did = Number(btn.getAttribute("data-did"));
      const d = (activeNpc.diary_entries || []).find((x) => x.id === did);
      if (d) speakTextWithVoiceConfig(d.content, activeNpc.voice_config, activeNpc.name);
    });
  });

  container.querySelectorAll(".btn-social-edit-diary").forEach((btn) => {
    btn.addEventListener("click", () => {
      editingDiaryState = {
        npcId: activeNpc.id,
        diaryId: Number(btn.getAttribute("data-did")),
      };
      renderNpcSocialModalContent();
    });
  });

  container.querySelectorAll(".btn-social-cancel-diary").forEach((btn) => {
    btn.addEventListener("click", () => {
      editingDiaryState = null;
      renderNpcSocialModalContent();
    });
  });

  container.querySelectorAll(".btn-social-save-diary").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const did = Number(btn.getAttribute("data-did"));
      const title = container.querySelector(".social-edit-diary-title")?.value || "";
      const mood = container.querySelector(".social-edit-diary-mood")?.value || "";
      const ingame_date = container.querySelector(".social-edit-diary-date")?.value || "";
      const content = container.querySelector(".social-edit-diary-content")?.value || "";
      appState = await api("/api/npc/diary/update", "POST", {
        npcId: activeNpc.id,
        diaryId: did,
        title,
        mood,
        ingame_date,
        content,
      });
      editingDiaryState = null;
      setStatus(`💾 Saved diary entry #${did} for ${activeNpc.name}`);
      renderAll();
      renderNpcSocialModalContent();
    });
  });

  container.querySelectorAll(".btn-social-del-diary").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const did = Number(btn.getAttribute("data-did"));
      appState = await api("/api/npc/diary/delete", "POST", {
        npcId: activeNpc.id,
        diaryId: did,
      });
      setStatus(`🗑️ Deleted diary entry #${did}`);
      renderAll();
      renderNpcSocialModalContent();
    });
  });

  // Bind Save Voice
  const btnSaveVoice = document.getElementById("btnSocialSaveVoice");
  if (btnSaveVoice) {
    btnSaveVoice.addEventListener("click", async () => {
      const sel = document.getElementById("socialVoicePresetSel");
      const opt = sel.options[sel.selectedIndex];
      const voice_config = {
        provider: opt.getAttribute("data-provider") || "piper",
        voice_id: sel.value,
        pitch: Number(document.getElementById("socialVoicePitch").value || 1.0),
        speed: Number(document.getElementById("socialVoiceSpeed").value || 1.0),
      };
      appState = await api("/api/npc/voice", "POST", {
        npcId: activeNpc.id,
        voice_config,
      });
      setStatus(`🔊 Saved voice preset for ${activeNpc.name}`);
      renderAll();
      renderNpcSocialModalContent();
    });
  }
}

function buildClientDetailedVisualLine(char, microLocation) {
  const isNpc = Boolean(char.physical);
  const rawHb = isNpc ? char.physical.height_build : char.height_build || "";
  const hbParts = rawHb.split(",").map((s) => s.trim()).filter(Boolean);
  const qualHeight = hbParts[0] || "average height";
  const qualWeight = hbParts.slice(1).join(", ") || rawHb || "average build";
  const hair = isNpc ? char.physical.hair : char.hair;
  const eyes = isNpc ? char.physical.eyes : char.eyes;
  const facial = isNpc && char.physical.facial_features ? `${char.physical.facial_features}, ${eyes}` : eyes;
  const marks = isNpc ? char.physical.distinguishing_marks : char.distinguishing_marks;
  const skinColor = char.ethnicity || "fair skin";
  const garments = (isNpc ? char.visual_state.garments : char.garments || []).join("; ") || "none";
  const accessories = (isNpc ? char.visual_state.accessories : char.accessories || []).join("; ") || "none";
  const pos = isNpc ? char.visual_state.current_position : `at ${microLocation || "scene"}`;
  return `${char.name}, portrayed by ${char.faceclaim}, age: ${char.age}, gender: ${char.gender}, skin color: ${skinColor}, facial features: ${facial}${marks && marks !== "none" ? ` (${marks})` : ""}, height: ${qualHeight}, weight: ${qualWeight}, hair: ${hair} — clothes: ${garments} — accessories: ${accessories} — position: ${pos}`;
}

function renderVisualNovelView(vp) {
  const { world, npcs, chatHistory, initialSceneBanner } = appState;
  const v = world.tracked_variables;
  const totalSteps = chatHistory.length; // 0 = Opening Scene, 1..totalSteps = Turn #1..N
  const currentStep =
    vnViewingTurnIndex === null || vnViewingTurnIndex > totalSteps
      ? totalSteps
      : Math.max(0, vnViewingTurnIndex);

  const displayedTurn = currentStep > 0 ? chatHistory[currentStep - 1] : null;
  const presentNpcs = npcs.filter((n) => n.location_state.is_present);

  const bgImage = displayedTurn?.image_url || chatHistory.at(-1)?.image_url || initialSceneBanner || "";
  const activeProse = displayedTurn ? displayedTurn.assistant_prose : world.first_message;
  const activeSpeaker = displayedTurn
    ? `📖 Narrator (${presentNpcs.length} NPCs in scene)`
    : `📖 Opening Scene`;

  vp.innerHTML = `
    <div class="vn-stage ${vnUiHidden ? "ui-hidden" : ""}" id="vnStageRoot">
      <!-- FULL-SCREEN GENERATED SCENE IMAGE (Environment + Characters, zero fake SVG sprites) -->
      <img class="vn-backdrop-img" id="vnSceneImg" src="${bgImage}" alt="Full-screen scene render" />

      <!-- FLOATING TOP HUD -->
      <div class="vn-top-hud">
        <div class="vn-hud-pill vn-hud-left">
          <span style="font-size:12.5px;font-weight:600;color:var(--accent-hover);">🕛 ${v.ingame_datetime} (${v.day_of_week})</span>
          <span style="font-size:12.5px;color:var(--text-primary);">📍 ${v.micro_location}</span>
          <div class="vn-vitals-compact" title="Qualitative Needs Ladders (Click Inspector to edit)">
            <span>🎂 Age ${v.custom?.protagonist_age ?? world.protagonist.age}</span>
            <span>🍽️ ${v.vitals.hunger}</span>
            <span>⚡ ${v.vitals.energy}</span>
            <span>🧼 ${v.vitals.hygiene}</span>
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
          <button id="btnVnRegenImage" style="padding:5px 10px;font-size:12px;" title="Generate / Re-render full-scene background image on the fly">
            🎨 Render Scene Image
          </button>
          <button id="btnVnNpcNetwork" class="btn-emerald" style="padding:5px 10px;font-size:12px;" title="Open Social-Network Character Inspector (Profiles, Avatars, Hybrid Memories, Diaries)">
            👥 NPC Network (${npcs.length})
          </button>
          <button id="btnVnInspectPrompt" style="padding:5px 10px;font-size:12px;" title="Inspect exactly what was sent and withheld from the LLM">
            🔍 Inspect Prompt
          </button>
          <button id="btnVnBacklog" style="padding:5px 10px;font-size:12px;">
            💬 History (${chatHistory.length})
          </button>
          <button id="btnVnInspector" style="padding:5px 11px;font-size:12px;">
            🗂️ World Inspector
          </button>
          <button id="btnVnToggleUi" style="padding:5px 9px;font-size:12px;" title="Hide/Show UI to view full-screen artwork">
            ${vnUiHidden ? "👁️ Show UI" : "👁️"}
          </button>
        </div>
      </div>

      <!-- RESIZABLE BOTTOM VISUAL NOVEL TEXTBOX + ACTION INPUT -->
      <div class="vn-bottom-wrap">
        <div class="vn-dialogue-box" id="vnDialogueBox" style="height:${vnBoxHeight}px;width:${vnBoxWidth}px;">
          <!-- DRAG HANDLE TO RESIZE CHAT WINDOW VERTICALLY -->
          <div class="vn-resize-handle" id="vnResizeHandle" title="Drag up or down to resize chat window height (or drag bottom-right corner to resize both width &amp; height)">
            <div class="vn-resize-grip"></div>
          </div>

          <div class="vn-speaker-bar">
            <div class="vn-speaker-name">
              <span>${activeSpeaker}</span>
              <button id="btnVnPlayMsg" class="btn-emerald" style="padding:3px 10px;font-size:11.5px;margin-left:6px;" title="Play / Read this message aloud via Local Piper TTS">
                ▶️ Play Message
              </button>
              <button id="btnVnStopMsg" style="padding:3px 8px;font-size:11.5px;display:${isSpeakingNow ? "inline-flex" : "none"};" title="Stop audio playback">
                ⏹️ Stop
              </button>
              <span class="tts-wave" id="vnTtsWave" style="display:${isSpeakingNow ? "inline-flex" : "none"};">
                <span></span><span></span><span></span>
              </span>
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              <button id="btnVnExpandBox" style="padding:3px 8px;font-size:11px;" title="Toggle Expand / Compact chat window height">
                ${vnBoxHeight > 380 ? "⤡ Compact" : "⤢ Expand"}
              </button>
              <button id="btnVnPrevTurn" style="padding:3px 8px;font-size:11px;" ${currentStep <= 0 ? "disabled" : ""} title="View previous message">◀ Prev</button>
              <span class="pill-tag ${currentStep === totalSteps ? "emerald" : ""}">
                ${currentStep === 0 ? `Opening Scene (0/${totalSteps})` : `Turn #${displayedTurn.turn_id} (${currentStep}/${totalSteps})`}
              </span>
              <button id="btnVnNextTurn" style="padding:3px 8px;font-size:11px;" ${currentStep >= totalSteps ? "disabled" : ""} title="View next message">Next ▶</button>
              <button id="btnVnBranchHere" style="padding:3px 8px;font-size:11px;" title="Fork / Branch a new roleplay from this turn">🌿 Branch</button>
              ${
                displayedTurn
                  ? `<button id="btnVnUndoLast" style="padding:3px 8px;font-size:11px;" title="Swipe / Rollback before this turn">↩️ Undo</button>`
                  : ""
              }
              <button id="btnVnDeleteRoleplay" style="padding:3px 8px;font-size:11px;color:#f87171;" title="Delete / Reset this roleplay playthrough">🗑️ Delete RP</button>
            </div>
          </div>

          ${
            displayedTurn
              ? `<div style="font-size:12px;color:var(--accent-hover);border-bottom:1px solid var(--border-subtle);padding-bottom:4px;"><strong>Your Action:</strong> ${displayedTurn.user_input}</div>`
              : ""
          }
          <div class="vn-prose-viewport" id="vnProseBox">${activeProse}</div>

          <div class="vn-input-row">
            <input id="vnActionInput" type="text" placeholder="What do you do? (Type your action or dialogue and press Enter)..." autocomplete="off" />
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
    vnViewingTurnIndex = null;
    setStatus("⏳ Simulating world, NPCs, 3D scene image & memories...");
    const resp = await api("/api/turn", "POST", { userInput: text });
    appState = resp.state;
    renderAll();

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

  document.getElementById("btnVnPlayMsg").addEventListener("click", () => {
    const leadNpc = presentNpcs[0];
    speakTextWithVoiceConfig(activeProse, leadNpc?.voice_config, leadNpc?.name || "Narrator");
    const stopBtn = document.getElementById("btnVnStopMsg");
    if (stopBtn) stopBtn.style.display = "inline-flex";
  });

  document.getElementById("btnVnStopMsg").addEventListener("click", () => {
    stopSpeakingAudio();
    setStatus("⏹️ Stopped audio playback");
  });

  document.getElementById("btnVnBranchHere").addEventListener("click", async () => {
    const targetTurnId = displayedTurn ? displayedTurn.turn_id : 0;
    vnViewingTurnIndex = null;
    appState = await api("/api/roleplay/branch", "POST", {
      worldId: appState.activeWorldId,
      targetTurnId,
    });
    setStatus(`🌿 Branched roleplay at Turn #${targetTurnId} → "${appState.world.name}"`);
    renderAll();
  });

  document.getElementById("btnVnDeleteRoleplay").addEventListener("click", async () => {
    stopSpeakingAudio();
    vnViewingTurnIndex = null;
    appState = await api("/api/roleplay/delete", "POST", { worldId: appState.activeWorldId });
    setStatus("🗑️ Deleted current roleplay playthrough");
    switchView("dashboard");
  });

  document.getElementById("btnVnPrevTurn").addEventListener("click", () => {
    if (currentStep > 0) {
      vnViewingTurnIndex = currentStep - 1;
      renderVisualNovelView(vp);
    }
  });

  document.getElementById("btnVnNextTurn").addEventListener("click", () => {
    if (currentStep < totalSteps) {
      vnViewingTurnIndex = currentStep + 1 === totalSteps ? null : currentStep + 1;
      renderVisualNovelView(vp);
    }
  });

  // Bind Top Drag-Resize Handle & Expand/Compact Toggle on VN Chat Window
  const dlgBox = document.getElementById("vnDialogueBox");
  const resizeHandle = document.getElementById("vnResizeHandle");
  if (dlgBox && resizeHandle) {
    resizeHandle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = dlgBox.offsetHeight;
      const onMove = (moveEv) => {
        const delta = startY - moveEv.clientY;
        const nextH = Math.max(170, Math.min(window.innerHeight * 0.82, startH + delta));
        vnBoxHeight = Math.round(nextH);
        dlgBox.style.height = `${vnBoxHeight}px`;
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        vnBoxWidth = dlgBox.offsetWidth;
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });

    dlgBox.addEventListener("mouseup", () => {
      if (dlgBox.offsetHeight >= 170) vnBoxHeight = dlgBox.offsetHeight;
      if (dlgBox.offsetWidth >= 420) vnBoxWidth = dlgBox.offsetWidth;
    });
  }

  document.getElementById("btnVnExpandBox").addEventListener("click", () => {
    vnBoxHeight = vnBoxHeight > 380 ? 260 : Math.round(window.innerHeight * 0.68);
    renderVisualNovelView(vp);
  });

  document.getElementById("btnVnRegenImage").addEventListener("click", async () => {
    setStatus("🎨 Requesting full-scene 16:9 image from configured txt2img provider...");
    const resp = await api("/api/scene/regenerate-image", "POST", {
      turnIndex: currentStep > 0 ? currentStep - 1 : chatHistory.length - 1,
    });
    appState = resp.state;
    if (!resp.rendered) {
      setStatus(`⚠️ ${resp.reason}`);
      alert(resp.reason);
      return;
    }
    const cacheBustedUrl = resp.imageUrl.startsWith("data:")
      ? resp.imageUrl
      : `${resp.imageUrl}?t=${Date.now()}`;
    if (currentStep === 0) {
      appState.initialSceneBanner = cacheBustedUrl;
    } else if (appState.chatHistory[currentStep - 1]) {
      appState.chatHistory[currentStep - 1].image_url = cacheBustedUrl;
    }
    setStatus(`🎨 ${resp.reason}`);
    renderAll();
  });

  document.getElementById("btnVnNpcNetwork").addEventListener("click", () => {
    openNpcSocialModal();
  });

  document.getElementById("btnVnInspectPrompt").addEventListener("click", () => {
    openPromptInspectorModal("full");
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
  if (btnUndo && displayedTurn) {
    btnUndo.addEventListener("click", async () => {
      vnViewingTurnIndex = null;
      appState = await api("/api/turn/rollback", "POST", { targetTurnId: displayedTurn.turn_id - 1 });
      setStatus(`↩️ Rolled back to Turn #${displayedTurn.turn_id - 1}`);
      renderAll();
    });
  }

  vp.querySelectorAll(".btn-vn-time").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const minutes = Number(btn.getAttribute("data-minutes"));
      const label = btn.getAttribute("data-label");
      vnViewingTurnIndex = null;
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
// SLIDE-OVER INSPECTOR DRAWER (Visual Lock, NPCs & Voices, Diaries, Events, History, 9-Slot / Prompt Inspector)
// ============================================================================
function renderInspectorDrawer() {
  if (!appState) return;
  const body = document.getElementById("inspectorDrawerBody");
  if (!body) return;

  const { world, npcs, events, chatHistory, compiledPromptPreview, voicePresets, characterVisualDescriptions } = appState;
  const v = world.tracked_variables;
  const latestTurn = chatHistory.at(-1);

  if (activeDrawerTab === "visuals") {
    const protDetailedLine =
      characterVisualDescriptions?.protagonist ||
      buildClientDetailedVisualLine(world.protagonist, v.micro_location);
    const presentNpcs = npcs.filter((n) => n.location_state.is_present);

    body.innerHTML = `
      <div class="panel-card">
        <div class="panel-title">
          <span>🧑‍🔬 Protagonist Detailed txt2img Visual Lock</span>
          <span class="pill-tag emerald">🎭 ${world.protagonist.faceclaim}</span>
        </div>
        <div class="mono-block" style="font-size:12px;color:var(--text-primary);">${protDetailedLine}</div>
        <div style="display:flex;flex-direction:column;gap:4px;margin-top:4px;">
          ${world.protagonist.garments.map((g) => `<div class="small-muted">👕 ${g}</div>`).join("")}
          ${world.protagonist.accessories.map((a) => `<div class="small-muted">🎒 ${a}</div>`).join("")}
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>👥 Present NPCs Detailed txt2img Visual Lock (${presentNpcs.length})</span>
        </div>
        ${
          presentNpcs.length
            ? presentNpcs
                .map((n) => {
                  const line =
                    characterVisualDescriptions?.[n.id] ||
                    buildClientDetailedVisualLine(n, v.micro_location);
                  return `<div style="background:var(--surface-1);padding:8px;border-radius:6px;border:1px solid var(--border-subtle);">
                    <div style="font-size:12px;font-weight:600;color:var(--accent-hover);margin-bottom:4px;">${n.name} (portrayed by ${n.faceclaim})</div>
                    <div class="mono-block" style="font-size:11.5px;max-height:140px;">${line}</div>
                  </div>`;
                })
                .join("")
            : `<div class="small-muted">No NPCs currently in scene.</div>`
        }
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>🎨 Full Compiled Scene txt2img Prompt</span>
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
        <span class="small-muted">🟢 Present in Scene: <strong>${npcs.filter((n) => n.location_state.is_present).length}</strong> · 🟣 Off-Screen World Actors: <strong>${npcs.filter((n) => !n.location_state.is_present).length}</strong></span>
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
          const detailedVisualLine =
            characterVisualDescriptions?.[npc.id] ||
            buildClientDetailedVisualLine(npc, v.micro_location);
          const rawHb = npc.physical?.height_build || "";
          const hbParts = rawHb.split(",").map((s) => s.trim()).filter(Boolean);
          const qualHeight = hbParts[0] || "average height";
          const qualWeight = hbParts.slice(1).join(", ") || rawHb || "average build";

          return `
          <div class="panel-card" data-npc-card="${npc.id}">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong>${npc.name} (${npc.age} yrs, ${npc.gender})</strong>
              <span class="pill-tag ${npc.location_state.is_present ? "emerald" : ""}">
                ${npc.location_state.is_present ? "🟢 In Scene" : `🟣 Off-Screen: ${npc.location_state.current_location}`}
              </span>
            </div>
            <div class="small-muted"><strong>Bio:</strong> ${npc.psychology.bio}</div>
            <div class="small-muted">🎯 <strong>Private Agenda:</strong> ${npc.psychology.private_agenda}</div>

            <!-- DETAILED TXT2IMG VISUAL DESCRIPTION BLOCK -->
            <div style="border-top:1px solid var(--border-subtle);padding-top:8px;display:flex;flex-direction:column;gap:6px;">
              <div class="field-label" style="color:var(--accent-hover);">📸 Detailed txt2img Visual Description</div>
              <div class="mono-block" style="font-size:11.5px;line-height:1.55;color:var(--text-primary);max-height:160px;">${detailedVisualLine}</div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:11.5px;color:var(--text-secondary);background:var(--surface-1);padding:8px;border-radius:6px;">
                <div><strong>Portrayed by:</strong> ${npc.faceclaim}</div>
                <div><strong>Skin Color:</strong> ${npc.ethnicity}</div>
                <div><strong>Height:</strong> ${qualHeight}</div>
                <div><strong>Weight/Build:</strong> ${qualWeight}</div>
                <div><strong>Hair:</strong> ${npc.physical.hair}</div>
                <div><strong>Facial Features:</strong> ${npc.physical.facial_features}, ${npc.physical.eyes}</div>
              </div>
              <div style="display:flex;flex-direction:column;gap:3px;">
                <span class="field-label">👕 Garments (Size, Make, Color, Pattern, Fabric):</span>
                ${(npc.visual_state.garments || []).map((g) => `<div class="small-muted">• ${g}</div>`).join("")}
                ${(npc.visual_state.accessories || []).map((a) => `<div class="small-muted">• 🎒 ${a}</div>`).join("")}
              </div>
            </div>

            <div style="border-top:1px solid var(--border-subtle);padding-top:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <div class="field-label">🧠 Segregated 1st-Person Memories (${npc.memories.length} · Buffer: ${npc.unconsolidated_event_ids.length}/2 events)</div>
                <button class="btn-add-npc-mem" data-npc-id="${npc.id}" style="padding:2px 8px;font-size:11px;">+ Add Memory</button>
              </div>
              ${
                npc.memories.length
                  ? npc.memories
                      .map((m) => {
                        const mKey = `${npc.id}::${m.id}`;
                        const isEditingMem = editingMemoryKey === mKey;
                        if (isEditingMem) {
                          return `
                          <div style="background:#0a0f12;padding:10px;border-radius:6px;border:1px solid var(--accent);margin-top:6px;display:flex;flex-direction:column;gap:6px;">
                            <div style="display:flex;gap:6px;">
                              <input class="edit-mem-datetime" value="${m.datetime}" placeholder="01-08-1991 night" style="flex:1;font-size:11.5px;padding:4px 8px;" />
                              <input class="edit-mem-tags" value="${(m.tags || []).join(", ")}" placeholder="tag1, tag2" style="flex:1;font-size:11.5px;padding:4px 8px;" />
                            </div>
                            <textarea class="edit-mem-content" rows="3" style="width:100%;font-size:12px;">${m.content}</textarea>
                            <div style="display:flex;gap:6px;justify-content:flex-end;">
                              <button class="btn-save-mem-edit btn-emerald" data-npc-id="${npc.id}" data-mem-id="${m.id}" style="padding:3px 10px;font-size:11px;">💾 Save Memory</button>
                              <button class="btn-cancel-mem-edit" style="padding:3px 8px;font-size:11px;">Cancel</button>
                            </div>
                          </div>`;
                        }
                        return `
                        <div style="background:#060809;padding:8px;border-radius:6px;border:1px solid var(--border-subtle);margin-top:4px;">
                          <div style="display:flex;justify-content:space-between;align-items:center;">
                            <div style="font-size:11px;color:var(--accent-hover);">[${m.datetime}] · Source Events: #${(m.source_event_ids || []).join(", #")} · Tags: ${m.tags.join(", ")}</div>
                            <div style="display:flex;gap:4px;">
                              <button class="btn-edit-npc-mem" data-npc-id="${npc.id}" data-mem-id="${m.id}" style="padding:2px 6px;font-size:10.5px;">✏️ Edit</button>
                              <button class="btn-del-npc-mem" data-npc-id="${npc.id}" data-mem-id="${m.id}" style="padding:2px 6px;font-size:10.5px;color:#f87171;">🗑️</button>
                            </div>
                          </div>
                          <div style="font-size:12px;color:var(--text-primary);margin-top:3px;">"${m.content}"</div>
                        </div>`;
                      })
                      .join("")
                  : `<div class="small-muted">No consolidated memories yet (generated every 2 witnessed events).</div>`
              }
            </div>

            <div style="border-top:1px solid var(--border-subtle);padding-top:8px;display:flex;flex-direction:column;gap:6px;">
              <div class="field-label">🔊 Individual Voice Override (Piper / Inworld / English Neural)</div>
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
        name: "Severus Snape",
        age: 31,
        gender: "male",
        ethnicity: "white British",
        faceclaim: "Alan Rickman",
        bio: "Potions Master and Head of Slytherin House at Hogwarts.",
        personality: "Cold, sardonic, fiercely guarded",
        private_agenda: "Watch over Lily Potter's daughter in secret while maintaining his cover.",
        is_present: false,
      });
      setStatus("✨ Spawned NPC 'Severus Snape'");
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

    // NPC Memory Edit / Save / Delete / Add handlers
    body.querySelectorAll(".btn-edit-npc-mem").forEach((btn) => {
      btn.addEventListener("click", () => {
        editingMemoryKey = `${btn.getAttribute("data-npc-id")}::${btn.getAttribute("data-mem-id")}`;
        renderInspectorDrawer();
      });
    });

    body.querySelectorAll(".btn-cancel-mem-edit").forEach((btn) => {
      btn.addEventListener("click", () => {
        editingMemoryKey = null;
        renderInspectorDrawer();
      });
    });

    body.querySelectorAll(".btn-save-mem-edit").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const npcId = btn.getAttribute("data-npc-id");
        const memoryId = Number(btn.getAttribute("data-mem-id"));
        const card = btn.closest("[data-npc-card]");
        const datetime = card.querySelector(".edit-mem-datetime").value.trim();
        const tags_text = card.querySelector(".edit-mem-tags").value.trim();
        const content = card.querySelector(".edit-mem-content").value.trim();
        editingMemoryKey = null;
        appState = await api("/api/npc/memory/update", "POST", {
          npcId,
          memoryId,
          datetime,
          tags_text,
          content,
        });
        setStatus(`💾 Updated memory #${memoryId}`);
        renderInspectorDrawer();
      });
    });

    body.querySelectorAll(".btn-del-npc-mem").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const npcId = btn.getAttribute("data-npc-id");
        const memoryId = Number(btn.getAttribute("data-mem-id"));
        appState = await api("/api/npc/memory/delete", "POST", { npcId, memoryId });
        setStatus(`🗑️ Deleted memory #${memoryId}`);
        renderInspectorDrawer();
      });
    });

    body.querySelectorAll(".btn-add-npc-mem").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const npcId = btn.getAttribute("data-npc-id");
        appState = await api("/api/npc/memory/add", "POST", {
          npcId,
          content: "New 1st-person memory — click Edit to customize.",
          tags_text: "custom",
        });
        setStatus("🧠 Added new memory to NPC");
        renderInspectorDrawer();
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
    const onscreenCount = events.filter((e) => e.scope === "onscreen").length;
    const offscreenCount = events.filter((e) => e.scope === "offscreen").length;

    const q = eventSearchQuery.trim().toLowerCase();
    const filteredEvents = [...events]
      .reverse()
      .filter((ev) => {
        if (eventScopeFilter !== "all" && ev.scope !== eventScopeFilter) return false;
        if (!q) return true;
        return (
          String(ev.id).includes(q) ||
          (ev.content || "").toLowerCase().includes(q) ||
          (ev.location || "").toLowerCase().includes(q) ||
          (ev.ingame_date || "").toLowerCase().includes(q) ||
          (ev.present_npcs || []).some((id) => id.toLowerCase().includes(q))
        );
      });

    const displayedEvents =
      eventRecentLimit === 0 ? filteredEvents : filteredEvents.slice(0, eventRecentLimit);

    body.innerHTML = `
      <div class="panel-card" style="padding:12px;gap:8px;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
          <span class="small-muted">
            🟢 <strong>On-Screen (${onscreenCount})</strong> · 🟣 <strong>Off-Screen (${offscreenCount})</strong> · Showing <strong>${displayedEvents.length}/${filteredEvents.length}</strong>
          </span>
          <div style="display:flex;gap:6px;align-items:center;">
            <select id="selEventScopeFilter" style="padding:4px 8px;font-size:11.5px;">
              <option value="all" ${eventScopeFilter === "all" ? "selected" : ""}>All Scopes</option>
              <option value="onscreen" ${eventScopeFilter === "onscreen" ? "selected" : ""}>🟢 On-Screen Only</option>
              <option value="offscreen" ${eventScopeFilter === "offscreen" ? "selected" : ""}>🟣 Off-Screen Only</option>
            </select>
            <select id="selEventRecentLimit" style="padding:4px 8px;font-size:11.5px;">
              <option value="10" ${eventRecentLimit === 10 ? "selected" : ""}>Recent 10</option>
              <option value="25" ${eventRecentLimit === 25 ? "selected" : ""}>Recent 25</option>
              <option value="50" ${eventRecentLimit === 50 ? "selected" : ""}>Recent 50</option>
              <option value="0" ${eventRecentLimit === 0 ? "selected" : ""}>Show All (${events.length})</option>
            </select>
          </div>
        </div>
        <div style="display:flex;gap:6px;">
          <input id="inputEventSearch" type="text" value="${eventSearchQuery}" placeholder="🔍 Search events by keyword, NPC, location, date, or #ID..." style="flex:1;padding:6px 10px;font-size:12px;" />
          ${
            eventSearchQuery
              ? `<button id="btnClearEventSearch" style="padding:4px 8px;font-size:11.5px;">✕ Clear</button>`
              : ""
          }
        </div>
      </div>

      ${
        displayedEvents.length
          ? displayedEvents
              .map((ev) => {
                const isEditingEv = editingEventId === ev.id;
                if (isEditingEv) {
                  return `
                  <div class="panel-card" data-ev-card="${ev.id}" style="border:1px solid var(--accent);">
                    <div style="display:flex;justify-content:space-between;align-items:center;">
                      <strong>✏️ Editing Event #${ev.id} (Turn #${ev.turn_id})</strong>
                      <select class="edit-ev-scope" style="padding:4px 8px;font-size:11.5px;">
                        <option value="onscreen" ${ev.scope === "onscreen" ? "selected" : ""}>🟢 On-Screen</option>
                        <option value="offscreen" ${ev.scope === "offscreen" ? "selected" : ""}>🟣 Off-Screen</option>
                      </select>
                    </div>
                    <div class="form-grid-2">
                      <div>
                        <label class="field-label">In-Game Date &amp; Time</label>
                        <input class="edit-ev-date" value="${ev.ingame_date}" style="width:100%;font-size:12px;" />
                      </div>
                      <div>
                        <label class="field-label">Location</label>
                        <input class="edit-ev-loc" value="${ev.location || ""}" style="width:100%;font-size:12px;" />
                      </div>
                    </div>
                    <div>
                      <label class="field-label">Witness NPC IDs (comma-separated)</label>
                      <input class="edit-ev-npcs" value="${(ev.present_npcs || []).join(", ")}" style="width:100%;font-size:12px;" />
                    </div>
                    <div>
                      <label class="field-label">Event Summary Content</label>
                      <textarea class="edit-ev-content" rows="3" style="width:100%;font-size:12.5px;">${ev.content}</textarea>
                    </div>
                    <div style="display:flex;gap:6px;justify-content:flex-end;">
                      <button class="btn-save-ev-edit btn-emerald" data-ev-id="${ev.id}" style="padding:4px 12px;font-size:11.5px;">💾 Save Event</button>
                      <button class="btn-cancel-ev-edit" style="padding:4px 10px;font-size:11.5px;">Cancel</button>
                    </div>
                  </div>`;
                }
                return `
                <div class="panel-card" style="border-left:3px solid ${ev.scope === "onscreen" ? "#10b981" : "#a855f7"};">
                  <div style="display:flex;justify-content:space-between;align-items:center;">
                    <span class="pill-tag ${ev.scope === "onscreen" ? "emerald" : ""}">
                      #${ev.id} · ${ev.scope === "onscreen" ? "🟢 ON-SCREEN TURN SUMMARY" : "🟣 OFF-SCREEN CAUSAL EVENT"} (Turn #${ev.turn_id})
                    </span>
                    <div style="display:flex;gap:6px;align-items:center;">
                      <span class="small-muted">${ev.ingame_date}</span>
                      <button class="btn-edit-ev" data-ev-id="${ev.id}" style="padding:2px 7px;font-size:11px;">✏️ Edit</button>
                      <button class="btn-del-ev" data-ev-id="${ev.id}" style="padding:2px 7px;font-size:11px;color:#f87171;">🗑️</button>
                    </div>
                  </div>
                  <div style="font-size:13px;line-height:1.55;color:var(--text-primary);">${ev.content}</div>
                  <div class="small-muted">📍 <strong>${ev.location || v.micro_location}</strong> · Witnessed by: <strong>${ev.present_npcs.join(", ") || "Protagonist only"}</strong> ${
                    ev.previous_event_id ? `· 🔗 <strong>Builds on Event #${ev.previous_event_id}</strong>` : ""
                  }</div>
                </div>`;
              })
              .join("")
          : `<div class="panel-card"><div class="small-muted">No matching events found.</div></div>`
      }
    `;

    const searchInput = document.getElementById("inputEventSearch");
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        eventSearchQuery = e.target.value;
        renderInspectorDrawer();
        const el = document.getElementById("inputEventSearch");
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    }

    const btnClearSearch = document.getElementById("btnClearEventSearch");
    if (btnClearSearch) {
      btnClearSearch.addEventListener("click", () => {
        eventSearchQuery = "";
        renderInspectorDrawer();
      });
    }

    document.getElementById("selEventScopeFilter").addEventListener("change", (e) => {
      eventScopeFilter = e.target.value;
      renderInspectorDrawer();
    });

    document.getElementById("selEventRecentLimit").addEventListener("change", (e) => {
      eventRecentLimit = Number(e.target.value);
      renderInspectorDrawer();
    });

    body.querySelectorAll(".btn-edit-ev").forEach((btn) => {
      btn.addEventListener("click", () => {
        editingEventId = Number(btn.getAttribute("data-ev-id"));
        renderInspectorDrawer();
      });
    });

    body.querySelectorAll(".btn-cancel-ev-edit").forEach((btn) => {
      btn.addEventListener("click", () => {
        editingEventId = null;
        renderInspectorDrawer();
      });
    });

    body.querySelectorAll(".btn-save-ev-edit").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.getAttribute("data-ev-id"));
        const card = btn.closest("[data-ev-card]");
        const scope = card.querySelector(".edit-ev-scope").value;
        const ingame_date = card.querySelector(".edit-ev-date").value.trim();
        const location = card.querySelector(".edit-ev-loc").value.trim();
        const present_npcs_text = card.querySelector(".edit-ev-npcs").value.trim();
        const content = card.querySelector(".edit-ev-content").value.trim();
        editingEventId = null;
        appState = await api("/api/event/update", "POST", {
          id,
          scope,
          ingame_date,
          location,
          present_npcs_text,
          content,
        });
        setStatus(`💾 Updated Event #${id}`);
        renderInspectorDrawer();
      });
    });

    body.querySelectorAll(".btn-del-ev").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.getAttribute("data-ev-id"));
        appState = await api("/api/event/delete", "POST", { id });
        setStatus(`🗑️ Deleted Event #${id}`);
        renderInspectorDrawer();
      });
    });
    return;
  }

  if (activeDrawerTab === "backlog") {
    body.innerHTML = `
      <div class="small-muted">Visual Novel Message History — Play any message aloud, branch a new playthrough from any turn, or rollback.</div>
      <div class="panel-card">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span class="pill-tag emerald">Opening Scene (Turn #0)</span>
          <div style="display:flex;gap:6px;">
            <button class="btn-drawer-play-msg btn-emerald" data-turn-idx="-1" style="padding:3px 9px;font-size:11px;">▶️ Play</button>
            <button class="btn-drawer-branch" data-target-turn="0" style="padding:3px 8px;font-size:11px;">🌿 Branch @ #0</button>
          </div>
        </div>
        <div class="small-muted" style="white-space:pre-wrap;color:var(--text-primary);">${world.first_message}</div>
      </div>
      ${chatHistory
        .map(
          (t, idx) => `
        <div class="panel-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="pill-tag emerald">Turn #${t.turn_id}</span>
            <div style="display:flex;gap:6px;">
              <button class="btn-drawer-play-msg btn-emerald" data-turn-idx="${idx}" style="padding:3px 9px;font-size:11px;">▶️ Play</button>
              <button class="btn-drawer-branch" data-target-turn="${t.turn_id}" style="padding:3px 8px;font-size:11px;">🌿 Branch Here</button>
              <button class="btn-drawer-rollback" data-target-turn="${t.turn_id - 1}" style="padding:3px 8px;font-size:11px;">↩️ Rollback Before #${t.turn_id}</button>
            </div>
          </div>
          <div style="font-size:12.5px;color:var(--accent-hover);"><strong>You:</strong> ${t.user_input}</div>
          <div class="small-muted" style="white-space:pre-wrap;color:var(--text-primary);">${t.assistant_prose}</div>
          ${
            t.offscreen_beats?.length
              ? `<div class="small-muted" style="border-top:1px solid var(--border-subtle);padding-top:6px;">🟣 Off-Screen: ${t.offscreen_beats.join(" | ")}</div>`
              : ""
          }
        </div>`
        )
        .join("")}
    `;

    body.querySelectorAll(".btn-drawer-play-msg").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-turn-idx"));
        const text = idx === -1 ? world.first_message : chatHistory[idx]?.assistant_prose;
        const leadNpc = npcs.find((n) => n.location_state.is_present);
        speakTextWithVoiceConfig(text, leadNpc?.voice_config, leadNpc?.name || "Narrator");
      });
    });

    body.querySelectorAll(".btn-drawer-branch").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const targetTurnId = Number(btn.getAttribute("data-target-turn"));
        vnViewingTurnIndex = null;
        appState = await api("/api/roleplay/branch", "POST", {
          worldId: appState.activeWorldId,
          targetTurnId,
        });
        setStatus(`🌿 Branched roleplay at Turn #${targetTurnId} → "${appState.world.name}"`);
        renderAll();
      });
    });

    body.querySelectorAll(".btn-drawer-rollback").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const targetTurnId = Number(btn.getAttribute("data-target-turn"));
        vnViewingTurnIndex = null;
        appState = await api("/api/turn/rollback", "POST", { targetTurnId });
        setStatus(`↩️ Rolled back to Turn #${targetTurnId}`);
        renderAll();
      });
    });
    return;
  }

  if (activeDrawerTab === "stack") {
    const withheld = compiledPromptPreview.withheldBreakdown || {};
    const sent = compiledPromptPreview.sentBreakdown || {};
    const fullText =
      compiledPromptPreview.fullConcatenatedContext ||
      `${compiledPromptPreview.cachedStaticPrefix || ""}\n\n---\n\n${compiledPromptPreview.dynamicContext || ""}\n\n---\n\n${compiledPromptPreview.postHistoryContext || ""}`;
    body.innerHTML = `
      <div class="panel-card" style="border-color:rgba(16,185,129,0.4);">
        <div class="panel-title">
          <span style="color:var(--accent-hover);">📜 COMPLETE CONTEXT SENT TO LLM (~${compiledPromptPreview.totalEstimatedTokens || Math.ceil(fullText.length / 4)} tok)</span>
          <button id="btnOpenFullScreenPromptModal" class="btn-emerald" style="padding:3px 10px;font-size:11.5px;">⤢ Open Full-Screen Inspector</button>
        </div>
        <div class="small-muted">Exact un-truncated prompt &amp; messages array sent to the Chat Agent LLM (Slots 1–9 + Chat History Turns):</div>
        <pre style="margin:4px 0 0;padding:12px;background:#060809;border:1px solid var(--border-std);border-radius:6px;font-family:'JetBrains Mono',monospace;font-size:11.5px;line-height:1.55;color:#e6edf3;white-space:pre-wrap;word-break:break-word;max-height:480px;overflow-y:auto;">${fullText.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>
      </div>

      <div class="panel-card" style="border-color:rgba(248,113,113,0.4);">
        <div class="panel-title">
          <span style="color:#f87171;">🚫 WITHHELD / NOT SENT TO LLM (Anti-Omniscience Segregation)</span>
        </div>
        <div class="small-muted">Everything below is actively <strong>excluded</strong> from the Chat Agent prompt so the narrator and present NPCs cannot read off-screen minds or know unseen events:</div>

        <div style="margin-top:6px;">
          <div class="field-label">🟣 Withheld Off-Screen NPCs (${(withheld.offscreenNpcsExcluded || []).length})</div>
          ${
            (withheld.offscreenNpcsExcluded || []).length
              ? withheld.offscreenNpcsExcluded
                  .map(
                    (n) => `<div style="background:var(--surface-1);padding:7px 9px;border-radius:6px;font-size:12px;margin-top:4px;border-left:3px solid #f87171;">
                      <strong>${n.name}</strong> (at ${n.location}) — ${n.privateMemoriesCount} private memory(s) &amp; agenda withheld.<br/>
                      <span class="small-muted">${n.reason}</span>
                    </div>`
                  )
                  .join("")
              : `<div class="small-muted">No off-screen NPCs currently withheld.</div>`
          }
        </div>

        <div style="margin-top:6px;">
          <div class="field-label">🟣 Withheld Off-Screen Events (${(withheld.offscreenEventsExcluded || []).length})</div>
          ${
            (withheld.offscreenEventsExcluded || []).length
              ? withheld.offscreenEventsExcluded
                  .map(
                    (e) => `<div style="background:var(--surface-1);padding:7px 9px;border-radius:6px;font-size:12px;margin-top:4px;border-left:3px solid #a855f7;">
                      <strong>Event #${e.id} (Turn #${e.turn_id} · ${e.location}):</strong> ${e.content}<br/>
                      <span class="small-muted">${e.reason}</span>
                    </div>`
                  )
                  .join("")
              : `<div class="small-muted">No off-screen events currently withheld.</div>`
          }
        </div>
      </div>
    `;
    const btnFullModal = document.getElementById("btnOpenFullScreenPromptModal");
    if (btnFullModal) {
      btnFullModal.addEventListener("click", () => openPromptInspectorModal("full"));
    }
    return;
  }
}

// ============================================================================
// VIEW 3: WORLD CARDS MANAGER (Library List Mode + Create/Edit Studio Mode)
// ============================================================================
let draftCustomVars = [];
let worldCardsMode = "list"; // "list" | "edit" | "create"

function renderWorldCardsManagerView(vp) {
  const { world, availableWorlds, lorebooksLibrary } = appState;

  // MODE 1: WORLD CARD LIBRARY LIST (List existing World Cards, Create New, Edit, Play, Delete)
  if (worldCardsMode === "list") {
    vp.innerHTML = `
      <div class="manager-wrap">
        <div class="dash-header">
          <div>
            <h1 class="dash-title">🌍 World Cards Library</h1>
            <p class="dash-subtitle">Select an existing World Card to play or edit, or create a brand-new World Card from scratch.</p>
          </div>
          <div style="display:flex;gap:10px;">
            <button id="btnOpenCreateWorldForm" class="btn-emerald">+ Create New World Card</button>
          </div>
        </div>

        ${
          availableWorlds.length === 0
            ? `<div class="panel-card" style="align-items:center;text-align:center;padding:36px;">
                <div style="font-size:17px;font-weight:600;">No World Cards Created Yet</div>
                <div class="small-muted" style="max-width:500px;margin:8px 0 16px;">Click below to open the World Card Creator and author your universe description, tracked variables, and opening scene.</div>
                <button id="btnEmptyCreateWorldCard" class="btn-emerald">+ Create Your First World Card</button>
              </div>`
            : `<div class="grid-cards">
                ${availableWorlds
                  .map(
                    (w) => `
                  <div class="world-card-tile">
                    <div style="display:flex;flex-direction:column;gap:10px;">
                      <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                        <div class="tile-title">${w.name}</div>
                        <span class="pill-tag ${w.hasStarted ? "emerald" : ""}">${w.hasStarted ? `Active · ${w.turnCount} turns` : "Ready"}</span>
                      </div>
                      <div class="tile-desc">${w.description}</div>
                      <div class="tile-meta">
                        <span class="pill-tag emerald">🎭 ${w.protagonistName} (${w.protagonistFaceclaim})</span>
                        <span class="pill-tag">👥 ${w.npcCount} NPCs</span>
                        <span class="pill-tag">📖 ${w.lorebookCount} Lorebook(s)</span>
                        <span class="pill-tag">🕛 ${w.ingameDatetime}</span>
                      </div>
                    </div>
                    <div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap;">
                      <button class="btn-emerald btn-wc-play" data-world-id="${w.id}" style="flex:1;min-width:120px;justify-content:center;">
                        ${w.hasStarted ? "▶ Resume" : "▶ Start"}
                      </button>
                      <button class="btn-wc-start-new" data-world-id="${w.id}" style="flex:0 0 auto;" title="Start a fresh playthrough from Turn #0">➕ New Run</button>
                      ${
                        w.hasStarted
                          ? `<button class="btn-wc-branch" data-world-id="${w.id}" style="flex:0 0 auto;" title="Fork / Branch this roleplay">🌿 Branch</button>`
                          : ""
                      }
                      <button class="btn-wc-edit" data-world-id="${w.id}" style="flex:0 0 auto;">✏️ Edit Card</button>
                      <button class="btn-wc-delete" data-world-id="${w.id}" style="flex:0 0 auto;color:#f87171;">🗑️ Delete</button>
                    </div>
                  </div>`
                  )
                  .join("")}
              </div>`
        }
      </div>
    `;

    document.getElementById("btnOpenCreateWorldForm").addEventListener("click", () => {
      draftCustomVars = [];
      worldCardsMode = "create";
      renderWorldCardsManagerView(vp);
    });

    const btnEmpty = document.getElementById("btnEmptyCreateWorldCard");
    if (btnEmpty) {
      btnEmpty.addEventListener("click", () => {
        draftCustomVars = [];
        worldCardsMode = "create";
        renderWorldCardsManagerView(vp);
      });
    }

    vp.querySelectorAll(".btn-wc-play").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const worldId = btn.getAttribute("data-world-id");
        vnViewingTurnIndex = null;
        appState = await api("/api/world/switch", "POST", { worldId, startCampaign: true });
        switchView("vn");
      });
    });

    vp.querySelectorAll(".btn-wc-start-new").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const worldId = btn.getAttribute("data-world-id");
        vnViewingTurnIndex = null;
        appState = await api("/api/roleplay/start-new", "POST", { worldId });
        setStatus(`➕ Started new roleplay "${appState.world.name}"`);
        switchView("vn");
      });
    });

    vp.querySelectorAll(".btn-wc-branch").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const worldId = btn.getAttribute("data-world-id");
        vnViewingTurnIndex = null;
        appState = await api("/api/roleplay/branch", "POST", { worldId });
        setStatus(`🌿 Branched roleplay into "${appState.world.name}"`);
        switchView("vn");
      });
    });

    vp.querySelectorAll(".btn-wc-edit").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const worldId = btn.getAttribute("data-world-id");
        draftCustomVars = [];
        appState = await api("/api/world/switch", "POST", { worldId });
        worldCardsMode = "edit";
        renderWorldCardsManagerView(vp);
      });
    });

    vp.querySelectorAll(".btn-wc-delete").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const worldId = btn.getAttribute("data-world-id");
        appState = await api("/api/world/delete", "POST", { worldId });
        setStatus("🗑️ Deleted World Card");
        renderWorldCardsManagerView(vp);
      });
    });
    return;
  }

  // MODE 2: CREATE NEW OR EDIT EXISTING WORLD CARD
  const isEditing = worldCardsMode === "edit" && Boolean(appState.activeWorldId && availableWorlds.length > 0);
  const p = isEditing ? world.protagonist : {};
  const v = isEditing ? world.tracked_variables : { ingame_datetime: "31-07-1991, 23:55", day_of_week: "Wednesday", custom: {} };

  if (isEditing && draftCustomVars.length === 0 && v.custom && Object.keys(v.custom).length > 0) {
    draftCustomVars = Object.entries(v.custom).map(([key, val]) => {
      const def = (world.variable_definitions || []).find((d) => d.key === `custom.${key}` || d.key === key);
      return {
        key,
        type: def?.type || (typeof val === "number" ? "number" : "string"),
        initialValue: String(val),
        rungs: (def?.rungs || []).join(", "),
        rule: def?.rule || "Updated by Variable Agent when changed in scene.",
      };
    });
  }

  vp.innerHTML = `
    <div class="manager-wrap">
      <div class="dash-header">
        <div>
          <button id="btnBackToWorldsList" style="margin-bottom:8px;font-size:12px;">← Back to World Cards Library</button>
          <h1 class="dash-title">${isEditing ? `✏️ Edit World Card: "${world.name}"` : "✨ Create New World Card"}</h1>
          <p class="dash-subtitle">Define your universe description, tracked variables, protagonist permanent identity, and opening First Message.</p>
        </div>
        <div style="display:flex;gap:10px;">
          ${
            isEditing
              ? `<button id="btnUpdateExistingWorld" class="btn-emerald">💾 Save Changes to "${world.name}"</button>
                 <button id="btnCreateWorldSubmit" class="btn">📄 Save as New Copy</button>`
              : `<button id="btnCreateWorldSubmit" class="btn-emerald">🚀 Create World Card &amp; Launch</button>`
          }
        </div>
      </div>

      <!-- 1. WORLD IDENTITY, LORE & SCENE ENVIRONMENT -->
      <div class="panel-card">
        <div class="panel-title"><span>1. World Identity, Lore &amp; Starting Scene</span></div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">World Name</label>
            <input id="nwName" value="${isEditing ? world.name : ""}" placeholder="e.g., Spider-Man Noir 1933 / Cyberpunk 2077 / Custom Universe" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Starting In-Game Date &amp; Time (DD-MM-YYYY, HH:MM)</label>
            <input id="nwDatetime" value="${v.ingame_datetime || "31-07-1991, 23:55"}" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Day of Week</label>
            <input id="nwDayOfWeek" value="${v.day_of_week || "Wednesday"}" style="width:100%;" />
          </div>
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Macro Location (City / Region / Country)</label>
            <input id="nwMacroLoc" value="${isEditing ? v.macro_location : ""}" placeholder="e.g., UK" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Starting Micro Location (Room / Specific Spot)</label>
            <input id="nwMicroLoc" value="${isEditing ? v.micro_location : ""}" placeholder="e.g., The hut in the rock" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Initial Scene Weather, Lighting &amp; Materials</label>
            <input id="nwWeather" value="${isEditing ? v.weather : ""}" placeholder="e.g., Raging sea storm" style="width:100%;" />
          </div>
        </div>
        <div>
          <label class="field-label">World Description &amp; Premise</label>
          <textarea id="nwDesc" rows="3" style="width:100%;" placeholder="Describe the universe, setting history, tone, and overarching premise...">${isEditing ? world.description : ""}</textarea>
        </div>
        <div>
          <label class="field-label">World Simulation Rules &amp; Knowledge Gates</label>
          <textarea id="nwRules" rows="3" style="width:100%;" placeholder="Define magic/physics laws, cultural baselines, or lore gates...">${isEditing ? world.world_rules : ""}</textarea>
        </div>
        <div>
          <label class="field-label">Opening First Message (Scene #0 Prose)</label>
          <textarea id="nwFirstMsg" rows="4" style="width:100%;" placeholder="Write the opening sensory scene that begins the roleplay...">${isEditing ? world.first_message : ""}</textarea>
        </div>
      </div>

      <!-- 2. PROTAGONIST PERMANENT BASE IDENTITY (NO STATIC AGE OR HARDCODED GARMENTS!) -->
      <div class="panel-card">
        <div class="panel-title">
          <span>2. 🎭 Protagonist Permanent Base Identity &amp; Faceclaim</span>
          <span class="pill-tag emerald">Age &amp; Garments Are Dynamic Variables — Not Hardcoded!</span>
        </div>
        <div class="small-muted">
          Only define the protagonist's permanent identity here. <strong>Age</strong> is a tracked variable that advances over time as dates/years pass, and <strong>Garments &amp; Accessories</strong> are extracted automatically from your Opening First Message and updated dynamically every turn by the Visual &amp; Variable Agents as clothes change in the story.
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Protagonist Full Name</label>
            <input id="nwProtName" value="${isEditing ? p.name : ""}" placeholder="e.g., Caroline Potter" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">POV Anchor</label>
            <input id="nwPovAnchor" value="${isEditing ? p.pov_anchor : ""}" placeholder="e.g., Caroline Potter" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Mandatory Real-Actor Faceclaim</label>
            <input id="nwFaceclaim" value="${isEditing ? p.faceclaim : ""}" placeholder="e.g., Abigail Cowen (auto-adds (younger) when minor)" style="width:100%;" />
          </div>
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Gender</label>
            <input id="nwProtGender" value="${p.gender || "female"}" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Ethnicity / Skin Color</label>
            <input id="nwProtEthnicity" value="${p.ethnicity || "white British"}" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Base Height &amp; Build</label>
            <input id="nwHeightBuild" value="${p.height_build || "short, slim"}" style="width:100%;" />
          </div>
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Hair (Length, Colour &amp; Style)</label>
            <input id="nwHair" value="${p.hair || "long, auburn, silky hair"}" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Eyes</label>
            <input id="nwEyes" value="${p.eyes || "green eyes"}" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Permanent Distinguishing Marks / Scars</label>
            <input id="nwMarks" value="${p.distinguishing_marks || "none"}" style="width:100%;" />
          </div>
        </div>
      </div>

      <!-- 3. TRACKED VARIABLES & DYNAMIC STATE SCHEMA BUILDER -->
      <div class="panel-card">
        <div class="panel-title">
          <span>3. 📊 Tracked Variables (Extracted &amp; Updated Over Time by Agents)</span>
          <button id="btnAddCustomVarRow" class="btn">+ Add Custom Tracked Variable</button>
        </div>
        <div class="small-muted">
          The Variable Updater Agent &amp; Visual Agent automatically extract and update these dynamic variables over time from your First Message and every turn:
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">
            <span class="pill-tag emerald">⏳ ingame_datetime &amp; day_of_week</span>
            <span class="pill-tag emerald">🎂 protagonist_age (currently: ${v.custom?.protagonist_age ?? p.age ?? "auto-extracted"})</span>
            <span class="pill-tag emerald">👕 protagonist_garments (dynamic scene attire)</span>
            <span class="pill-tag emerald">🎒 protagonist_accessories (dynamic worn/held items)</span>
            <span class="pill-tag emerald">📍 macro_location &amp; micro_location</span>
            <span class="pill-tag emerald">🌧️ weather &amp; lighting</span>
            <span class="pill-tag emerald">🍽️ 6 Qualitative Vitals Ladders</span>
          </div>
        </div>

        <div id="customVarsBuilderList" style="display:flex;flex-direction:column;gap:10px;">
          ${
            draftCustomVars.length === 0
              ? `<div class="small-muted" style="padding:10px;background:var(--surface-1);border-radius:6px;">No custom variables added yet. Click <strong>+ Add Custom Tracked Variable</strong> to define world-specific counters, flags, or custom qualitative ladders.</div>`
              : draftCustomVars
                  .map(
                    (cv, idx) => `
                  <div class="form-grid-3" style="background:var(--surface-1);padding:10px;border-radius:8px;border:1px solid var(--border-subtle);align-items:end;">
                    <div>
                      <label class="field-label">Variable Name / Key</label>
                      <input class="cv-key" data-idx="${idx}" value="${cv.key}" placeholder="e.g. galleons or corruption" style="width:100%;" />
                    </div>
                    <div>
                      <label class="field-label">Type &amp; Initial Value / Ladder Rungs</label>
                      <div style="display:flex;gap:6px;">
                        <select class="cv-type" data-idx="${idx}">
                          <option value="number" ${cv.type === "number" ? "selected" : ""}>Number</option>
                          <option value="string" ${cv.type === "string" ? "selected" : ""}>String</option>
                          <option value="ladder" ${cv.type === "ladder" ? "selected" : ""}>Qualitative Ladder</option>
                          <option value="boolean" ${cv.type === "boolean" ? "selected" : ""}>Boolean</option>
                        </select>
                        <input class="cv-val" data-idx="${idx}" value="${cv.initialValue}" placeholder="Initial value (e.g. 50)" style="flex:1;" />
                      </div>
                    </div>
                    <div style="display:flex;gap:6px;">
                      <div style="flex:1;">
                        <label class="field-label">Agent Update Rule</label>
                        <input class="cv-rule" data-idx="${idx}" value="${cv.rule}" placeholder="When should the Variable Agent update this?" style="width:100%;" />
                      </div>
                      <button class="btn-del-cv" data-idx="${idx}" style="color:#f87171;">✕</button>
                    </div>
                  </div>`
                  )
                  .join("")
          }
        </div>
      </div>

      <!-- 4. ATTACH LOREBOOKS FROM LIBRARY -->
      <div class="panel-card">
        <div class="panel-title">
          <span>4. 📖 Attach Lorebooks to This World Card</span>
          <button id="btnGoToLorebooksFromWorld" style="font-size:11.5px;padding:4px 10px;">Open Lorebook Studio →</button>
        </div>
        ${
          (lorebooksLibrary || []).length === 0
            ? `<div class="small-muted">No Lorebooks in your library yet. Go to <strong>📖 Lorebooks</strong> in the top navbar to create or import a SillyTavern Lorebook.</div>`
            : `<div style="display:flex;gap:12px;flex-wrap:wrap;">
                ${lorebooksLibrary
                  .map((lb) => {
                    const isAttached = (world.lorebooks || []).some((b) => b.name === lb.name);
                    return `<label class="small-muted" style="background:var(--surface-1);padding:8px 12px;border-radius:6px;border:1px solid var(--border-std);">
                      <input type="checkbox" class="chk-attach-lb" value="${lb.id}" ${isAttached ? "checked" : ""} />
                      <strong>${lb.name}</strong> (${Object.keys(lb.entries || {}).length} entries)
                    </label>`;
                  })
                  .join("")}
              </div>`
        }
      </div>
    </div>
  `;

  const btnBackToList = document.getElementById("btnBackToWorldsList");
  if (btnBackToList) {
    btnBackToList.addEventListener("click", () => {
      worldCardsMode = "list";
      renderWorldCardsManagerView(vp);
    });
  }

  // Sync draftCustomVars inputs
  const syncCustomVarsFromDom = () => {
    vp.querySelectorAll(".cv-key").forEach((el) => {
      const idx = Number(el.getAttribute("data-idx"));
      if (draftCustomVars[idx]) draftCustomVars[idx].key = el.value.trim();
    });
    vp.querySelectorAll(".cv-type").forEach((el) => {
      const idx = Number(el.getAttribute("data-idx"));
      if (draftCustomVars[idx]) draftCustomVars[idx].type = el.value;
    });
    vp.querySelectorAll(".cv-val").forEach((el) => {
      const idx = Number(el.getAttribute("data-idx"));
      if (draftCustomVars[idx]) draftCustomVars[idx].initialValue = el.value.trim();
    });
    vp.querySelectorAll(".cv-rule").forEach((el) => {
      const idx = Number(el.getAttribute("data-idx"));
      if (draftCustomVars[idx]) draftCustomVars[idx].rule = el.value.trim();
    });
  };

  document.getElementById("btnAddCustomVarRow").addEventListener("click", () => {
    syncCustomVarsFromDom();
    draftCustomVars.push({
      key: `custom_var_${draftCustomVars.length + 1}`,
      type: "number",
      initialValue: "0",
      rungs: "",
      rule: "Updated by Variable Agent when changed in scene.",
    });
    renderWorldCardsManagerView(vp);
  });

  vp.querySelectorAll(".btn-del-cv").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncCustomVarsFromDom();
      const idx = Number(btn.getAttribute("data-idx"));
      draftCustomVars.splice(idx, 1);
      renderWorldCardsManagerView(vp);
    });
  });

  document.getElementById("btnGoToLorebooksFromWorld").addEventListener("click", () => {
    switchView("lorebooks");
  });

  vp.querySelectorAll(".btn-mgr-select-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      draftCustomVars = [];
      appState = await api("/api/world/switch", "POST", { worldId: btn.getAttribute("data-world-id") });
      renderAll();
    });
  });

  vp.querySelectorAll(".btn-mgr-delete-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      draftCustomVars = [];
      appState = await api("/api/world/delete", "POST", { worldId: btn.getAttribute("data-world-id") });
      setStatus("🗑️ Deleted World Card");
      renderAll();
    });
  });

  const collectWorldFormPayload = () => {
    syncCustomVarsFromDom();
    const customObj = {};
    const varDefs = [];
    for (const cv of draftCustomVars) {
      if (!cv.key) continue;
      customObj[cv.key] =
        cv.type === "number"
          ? Number(cv.initialValue || 0)
          : cv.type === "boolean"
            ? cv.initialValue === "true"
            : cv.initialValue;
      varDefs.push({
        key: `custom.${cv.key}`,
        type: cv.type,
        rule: cv.rule,
      });
    }
    const attachedBookIds = Array.from(vp.querySelectorAll(".chk-attach-lb:checked")).map(
      (el) => el.value
    );

    return {
      name: document.getElementById("nwName").value.trim() || "Custom World",
      ingame_datetime: document.getElementById("nwDatetime").value.trim() || "31-07-1991, 23:55",
      day_of_week: document.getElementById("nwDayOfWeek").value.trim() || "Wednesday",
      macro_location: document.getElementById("nwMacroLoc").value.trim() || "Macro Location",
      micro_location: document.getElementById("nwMicroLoc").value.trim() || "Starting Scene",
      weather: document.getElementById("nwWeather").value.trim() || "Clear sky",
      description: document.getElementById("nwDesc").value,
      world_rules: document.getElementById("nwRules").value,
      first_message: document.getElementById("nwFirstMsg").value,
      protagonist_name: document.getElementById("nwProtName").value.trim() || "Protagonist",
      pov_anchor: document.getElementById("nwPovAnchor").value.trim() || "the protagonist",
      protagonist_faceclaim: document.getElementById("nwFaceclaim").value.trim() || "Abigail Cowen",
      protagonist_gender: document.getElementById("nwProtGender").value.trim() || "female",
      protagonist_ethnicity: document.getElementById("nwProtEthnicity").value.trim() || "European",
      height_build: document.getElementById("nwHeightBuild").value.trim(),
      hair: document.getElementById("nwHair").value.trim(),
      eyes: document.getElementById("nwEyes").value.trim(),
      distinguishing_marks: document.getElementById("nwMarks").value.trim(),
      custom_variables: customObj,
      variable_definitions: varDefs,
      attached_lorebook_ids: attachedBookIds,
    };
  };

  document.getElementById("btnCreateWorldSubmit").addEventListener("click", async () => {
    setStatus("🧠 Extracting initial variables, age, garments & NPCs from First Message...");
    const payload = collectWorldFormPayload();
    appState = await api("/api/world/create", "POST", { ...payload, startImmediately: true });
    setStatus(`🌍 Created & launched World Card "${appState.world.name}"`);
    switchView("vn");
  });

  const btnUpdate = document.getElementById("btnUpdateExistingWorld");
  if (btnUpdate) {
    btnUpdate.addEventListener("click", async () => {
      const payload = collectWorldFormPayload();
      appState = await api("/api/world/update", "POST", {
        name: payload.name,
        description: payload.description,
        world_rules: payload.world_rules,
        first_message: payload.first_message,
        ingame_datetime: payload.ingame_datetime,
        macro_location: payload.macro_location,
        micro_location: payload.micro_location,
        weather: payload.weather,
        protagonist: {
          name: payload.protagonist_name,
          pov_anchor: payload.pov_anchor,
          faceclaim: payload.protagonist_faceclaim,
          gender: payload.protagonist_gender,
          ethnicity: payload.protagonist_ethnicity,
          height_build: payload.height_build,
          hair: payload.hair,
          eyes: payload.eyes,
          distinguishing_marks: payload.distinguishing_marks,
        },
        custom: payload.custom_variables,
        replaceCustom: true,
        attached_lorebook_ids: payload.attached_lorebook_ids,
      });
      setStatus(`💾 Saved updates to World Card "${appState.world.name}"`);
      renderAll();
    });
  }
}

// ============================================================================
// VIEW 4: SILLYTAVERN LOREBOOKS (WORLD INFO) MANAGER (Create / Select / Import / Edit)
// ============================================================================
function renderLorebooksManagerView(vp) {
  const library = appState.lorebooksLibrary || [];
  const activeBook =
    library.find((b) => b.id === appState.activeLorebookId) || library[0] || null;
  const entries = activeBook ? Object.values(activeBook.entries || {}) : [];

  vp.innerHTML = `
    <div class="manager-wrap">
      <div class="dash-header">
        <div>
          <h1 class="dash-title">📖 Lorebook Studio (SillyTavern World Info)</h1>
          <p class="dash-subtitle">Create new Lorebooks, switch between books in your library, or import/export SillyTavern World Info JSON files.</p>
        </div>
        ${
          activeBook
            ? `<div style="display:flex;gap:8px;">
                <a href="/api/lorebook/export/${activeBook.id}" target="_blank" class="btn btn-emerald" style="text-decoration:none;">⬇️ Export "${activeBook.name}" (.json)</a>
                <button id="btnDeleteActiveLorebook" style="color:#f87171;">🗑️ Delete Book</button>
              </div>`
            : ""
        }
      </div>

      <!-- TOP BAR: SELECT LOREBOOK OR CREATE / IMPORT NEW LOREBOOK -->
      <div class="grid-cards">
        <div class="panel-card">
          <div class="panel-title"><span>1. Select or Create a Lorebook</span></div>
          <div>
            <label class="field-label">Active Lorebook in Studio (${library.length} in Library)</label>
            <select id="selActiveLorebook" style="width:100%;">
              ${
                library.length === 0
                  ? `<option value="">-- No Lorebooks created yet --</option>`
                  : library
                      .map(
                        (b) =>
                          `<option value="${b.id}" ${b.id === activeBook?.id ? "selected" : ""}>📖 ${b.name} (${Object.keys(b.entries || {}).length} entries)</option>`
                      )
                      .join("")
              }
            </select>
          </div>
          <div style="border-top:1px solid var(--border-subtle);padding-top:10px;display:flex;flex-direction:column;gap:8px;">
            <label class="field-label">Create Brand-New Lorebook</label>
            <div style="display:flex;gap:8px;">
              <input id="newLbName" placeholder="New Lorebook Name (e.g., Cyberpunk 2077 World Info)" style="flex:1;" />
              <button id="btnCreateNewLorebook" class="btn-emerald">+ Create Book</button>
            </div>
          </div>
        </div>

        <div class="panel-card">
          <div class="panel-title">
            <span>2. Import SillyTavern World Info (.json)</span>
            <button id="btnImportLorebookJson" class="btn-emerald">📥 Import into Library</button>
          </div>
          <div>
            <label class="field-label">Upload SillyTavern JSON File</label>
            <input type="file" id="fileImportLorebook" accept=".json,application/json" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Or Paste SillyTavern Lorebook JSON</label>
            <textarea id="lbImportJson" rows="2" style="width:100%;" placeholder='{"name": "My Book", "entries": {"0": {"uid": 0, "key": ["..."], "content": "..."}}}'></textarea>
          </div>
        </div>
      </div>

      ${
        activeBook
          ? `
        <!-- ACTIVE LOREBOOK ENTRY BUILDER -->
        <div class="panel-card">
          <div class="panel-title">
            <span>Add Entry to "${activeBook.name}"</span>
            <button id="btnAddLorebookEntry" class="btn-emerald">+ Add Entry to Book</button>
          </div>
          <div class="form-grid-3">
            <div>
              <label class="field-label">Entry Title / Memo</label>
              <input id="lbComment" placeholder="e.g. Arasaka Counter-Intel" style="width:100%;" />
            </div>
            <div>
              <label class="field-label">Primary Keys (comma-sep or /regex/i)</label>
              <input id="lbKeys" placeholder="arasaka, counter-intel" style="width:100%;" />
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
          <div class="form-grid-3">
            <div>
              <label class="field-label">Insertion Order (100=world, 200=loc, 400=npc)</label>
              <input id="lbOrder" type="number" value="100" style="width:100%;" />
            </div>
            <div>
              <label class="field-label">Insertion Position</label>
              <select id="lbPosition" style="width:100%;">
                <option value="0">0 — Before World/Char Defs</option>
                <option value="1" selected>1 — After World/Char Defs</option>
                <option value="2">2 — Top of Author's Note</option>
                <option value="3">3 — Bottom of Author's Note</option>
                <option value="4">4 — @ Depth in Chat</option>
              </select>
            </div>
            <div style="display:flex;align-items:flex-end;">
              <label class="small-muted"><input type="checkbox" id="lbConstant" /> 🔵 Constant Entry (always active)</label>
            </div>
          </div>
          <div>
            <label class="field-label">Entry Content (Standalone present-tense lore injected when triggered)</label>
            <textarea id="lbContent" rows="3" style="width:100%;"></textarea>
          </div>
        </div>

        <div class="panel-card">
          <div class="panel-title"><span>Entries in "${activeBook.name}" (${entries.length})</span></div>
          ${
            entries.length === 0
              ? `<div class="small-muted">This Lorebook has 0 entries. Add your first entry above!</div>`
              : `<div style="display:flex;flex-direction:column;gap:8px;">
                  ${entries
                    .map(
                      (e) => `
                    <div style="background:var(--surface-1);border:1px solid var(--border-subtle);border-radius:8px;padding:12px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;">
                        <strong>${e.constant ? "🔵 [Constant]" : "🟢 [Keyword]"} ${e.comment} (Order: ${e.order})</strong>
                        <div style="display:flex;gap:8px;align-items:center;">
                          <span class="pill-tag emerald">Keys: ${(e.key || []).join(", ")}</span>
                          <button class="btn-del-lb-entry" data-uid="${e.uid}" style="padding:3px 8px;color:#f87171;">✕</button>
                        </div>
                      </div>
                      <div class="small-muted" style="margin-top:6px;">${e.content}</div>
                    </div>`
                    )
                    .join("")}
                </div>`
          }
        </div>`
          : `<div class="panel-card" style="align-items:center;text-align:center;padding:32px;">
              <div style="font-size:16px;font-weight:600;">No Lorebook Selected</div>
              <div class="small-muted" style="max-width:480px;margin-top:6px;">Create a new Lorebook above or import an existing SillyTavern World Info <code>.json</code> file to start adding entries.</div>
            </div>`
      }
    </div>
  `;

  const selLb = document.getElementById("selActiveLorebook");
  if (selLb) {
    selLb.addEventListener("change", async (e) => {
      if (!e.target.value) return;
      appState = await api("/api/lorebook/select", "POST", { lorebookId: e.target.value });
      renderAll();
    });
  }

  document.getElementById("btnCreateNewLorebook").addEventListener("click", async () => {
    const name = document.getElementById("newLbName").value.trim() || "New Lorebook";
    const resp = await api("/api/lorebook/create", "POST", { name });
    appState = resp.state;
    setStatus(`📖 Created Lorebook "${resp.created.name}"`);
    renderAll();
  });

  const btnDelBook = document.getElementById("btnDeleteActiveLorebook");
  if (btnDelBook && activeBook) {
    btnDelBook.addEventListener("click", async () => {
      appState = await api("/api/lorebook/delete", "POST", { lorebookId: activeBook.id });
      setStatus("🗑️ Deleted Lorebook");
      renderAll();
    });
  }

  const fileInput = document.getElementById("fileImportLorebook");
  if (fileInput) {
    fileInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      const parsed = JSON.parse(text);
      const resp = await api("/api/lorebook/import", "POST", {
        name: file.name.replace(/\.json$/i, ""),
        lorebook: parsed,
      });
      appState = resp.state;
      setStatus(`📥 Imported Lorebook "${resp.imported.name}"`);
      renderAll();
    });
  }

  document.getElementById("btnImportLorebookJson").addEventListener("click", async () => {
    const raw = document.getElementById("lbImportJson").value.trim();
    if (!raw) return;
    const resp = await api("/api/lorebook/import", "POST", { lorebook: JSON.parse(raw) });
    appState = resp.state;
    setStatus(`📥 Imported SillyTavern Lorebook "${resp.imported.name}"`);
    renderAll();
  });

  const btnAddEntry = document.getElementById("btnAddLorebookEntry");
  if (btnAddEntry && activeBook) {
    btnAddEntry.addEventListener("click", async () => {
      const content = document.getElementById("lbContent").value.trim();
      if (!content) return;
      const resp = await api("/api/lorebook/entry", "POST", {
        lorebookId: activeBook.id,
        comment: document.getElementById("lbComment").value.trim(),
        key: document.getElementById("lbKeys").value.trim(),
        keysecondary: document.getElementById("lbSecondaryKeys").value.trim(),
        selectiveLogic: Number(document.getElementById("lbSelectiveLogic").value),
        order: Number(document.getElementById("lbOrder").value || 100),
        position: Number(document.getElementById("lbPosition").value || 1),
        content,
        constant: document.getElementById("lbConstant").checked,
      });
      appState = resp.state;
      setStatus(`📖 Added entry "${resp.entry.comment}" to "${activeBook.name}"`);
      renderAll();
    });
  }

  vp.querySelectorAll(".btn-del-lb-entry").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const uid = Number(btn.getAttribute("data-uid"));
      appState = await api("/api/lorebook/entry/delete", "POST", {
        lorebookId: activeBook.id,
        uid,
      });
      setStatus(`🗑️ Deleted entry #${uid}`);
      renderAll();
    });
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
        <div class="panel-title">
          <span>2. Visual Novel Scene &amp; Portrait Renderer (Graydient AI v3 Workflows, fal.ai, Local ComfyUI)</span>
          <button id="btnFetchGraydientWorkflows" style="font-size:11.5px;padding:4px 10px;">🔄 Fetch My Graydient txt2img Workflows</button>
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Active txt2img Provider</label>
            <select id="selImageProvider" style="width:100%;">
              <option value="svg_preview" ${ps.imageProviderType === "svg_preview" ? "selected" : ""}>None (No Live txt2img Configured)</option>
              <option value="graydient" ${ps.imageProviderType === "graydient" ? "selected" : ""}>Graydient AI (v3 SSE Stream + /render/{hash} Poll Hybrid)</option>
              <option value="fal" ${ps.imageProviderType === "fal" ? "selected" : ""}>fal.ai (Flux Pro / Dev / Custom LoRA)</option>
              <option value="comfyui" ${ps.imageProviderType === "comfyui" ? "selected" : ""}>Local ComfyUI (http://127.0.0.1:8188 Workflow API)</option>
            </select>
          </div>
          <div>
            <label class="field-label">Graydient / fal.ai API Key</label>
            <input id="inputImageApiKey" type="password" placeholder="Enter Graydient Bearer Token or fal.ai Key..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Graydient txt2img Workflow Preset</label>
            <select id="selGraydientWorkflow" style="width:100%;">
              ${(appState.graydientWorkflows || [])
                .map(
                  (wf) =>
                    `<option value="${wf.slug}" ${(ps.graydientWorkflow || "flux-dev") === wf.slug ? "selected" : ""}>/${wf.slug} — ${wf.name}</option>`
                )
                .join("")}
            </select>
          </div>
        </div>
        <div style="margin-top:8px;">
          <label class="field-label">Custom Workflow Slug / fal.ai Endpoint / Local ComfyUI Base URL</label>
          <input id="inputImageEndpoint" value="${ps.graydientWorkflow || ps.falEndpoint || "flux-dev"}" placeholder="e.g. flux-dev, juggernaut-xl, fal-ai/flux-pro, or http://127.0.0.1:8188" style="width:100%;" />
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

  const selGrayWf = document.getElementById("selGraydientWorkflow");
  if (selGrayWf) {
    selGrayWf.addEventListener("change", () => {
      document.getElementById("inputImageEndpoint").value = selGrayWf.value;
    });
  }

  const btnFetchGrayWf = document.getElementById("btnFetchGraydientWorkflows");
  if (btnFetchGrayWf) {
    btnFetchGrayWf.addEventListener("click", async () => {
      btnFetchGrayWf.textContent = "⏳ Fetching from Graydient v3 API...";
      const keyVal = document.getElementById("inputImageApiKey").value.trim();
      const resp = await api("/api/graydient/workflows", "POST", { apiKey: keyVal });
      appState = resp.state;
      setStatus(
        `🎨 Loaded ${resp.workflows.length} Graydient txt2img workflows (${
          resp.source === "live_api" ? "Live Graydient Account API" : "Curated v3 Catalog"
        })`
      );
      renderAll();
    });
  }

  document.getElementById("btnSaveProviders").addEventListener("click", async () => {
    defaultTtsEngine = document.getElementById("selTtsEngine").value;
    autoReadTts = document.getElementById("chkAutoReadTts").checked;
    const tokenVal = document.getElementById("inputLlmToken").value;
    const imgKeyVal = document.getElementById("inputImageApiKey").value.trim();
    const imgEndpointVal = document.getElementById("inputImageEndpoint").value.trim();
    const selImgType = document.getElementById("selImageProvider").value;
    const payload = {
      useLiveLLM: document.getElementById("chkUseLiveLLM").checked,
      imageProviderType: selImgType,
      graydientWorkflow: imgEndpointVal,
      falEndpoint: imgEndpointVal,
      comfyBaseUrl: imgEndpointVal.startsWith("http") ? imgEndpointVal : "http://127.0.0.1:8188",
      chatAgent: {
        provider: document.getElementById("selLlmProvider").value,
        model: document.getElementById("inputChatModel").value,
      },
    };
    if (tokenVal) payload.chatAgent["api" + "Key"] = tokenVal;
    if (imgKeyVal) {
      payload["graydientApi" + "Key"] = imgKeyVal;
      payload["falApi" + "Key"] = imgKeyVal;
    }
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

  document.getElementById("btnCloseNpcSocialModal").addEventListener("click", closeNpcSocialModal);
  document.getElementById("npcSocialModal").addEventListener("click", (e) => {
    if (e.target.id === "npcSocialModal") closeNpcSocialModal();
  });

  document.getElementById("btnClosePromptModal").addEventListener("click", closePromptInspectorModal);
  document.getElementById("promptInspectorModal").addEventListener("click", (e) => {
    if (e.target.id === "promptInspectorModal") closePromptInspectorModal();
  });
  document.querySelectorAll(".btn-pm-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      openPromptInspectorModal(btn.getAttribute("data-pmtab"));
    });
  });
  document.getElementById("btnCopyFullPrompt").addEventListener("click", async () => {
    const cp = appState?.compiledPromptPreview || {};
    const txt =
      cp.fullConcatenatedContext ||
      `${cp.cachedStaticPrefix || ""}\n\n---\n\n${cp.dynamicContext || ""}\n\n---\n\n${cp.postHistoryContext || ""}`;
    try {
      await navigator.clipboard.writeText(txt);
      setStatus("📋 Copied full LLM prompt context to clipboard!");
    } catch {
      // ignore
    }
  });

  document.querySelectorAll(".drawer-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-dtab");
      if (tab === "npcs") {
        openNpcSocialModal();
        return;
      }
      document.querySelectorAll(".drawer-tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activeDrawerTab = tab;
      const body = document.getElementById("inspectorDrawerBody");
      if (body) body.scrollTop = 0;
      renderInspectorDrawer();
    });
  });

  renderAll();
});

let appState = null;
let currentView = "dashboard"; // Starts on Dashboard (NEVER forces an unrequested running game)
let activeDrawerTab = "visuals";
let autoReadTts = true;
let defaultTtsEngine = "piper"; // "piper" | "inworld"
let activeSettingsTab = "providers";
let appearancePreferences = null;
let appearanceModule = null;
let appearancePreferencesPersisted = null;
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
    activeSettingsTab = "providers";
    renderSettingsView(vp);
  } else if (currentView === "settings") {
    renderSettingsView(vp);
  }

  renderInspectorDrawer();
}

// ============================================================================
// VIEW 1: MAIN DASHBOARD (Ongoing Roleplays & World Card Library)
// ============================================================================
function renderDashboardView(vp) {
  const chats = appState.availableWorlds || [];
  const ongoing = chats.filter((w) => w.hasStarted);
  const worldCards = appState.worldCardsLibrary || [];

  vp.innerHTML = `
    <div class="dashboard-wrap">
      <div class="dash-header">
        <div>
          <h1 class="dash-title">WorldForge Dashboard</h1>
          <p class="dash-subtitle">Reusable World Cards separated from active Roleplay Chats — with multi-location off-screen simulation, 128-dim vector memories, and full-screen Visual Novel stage.</p>
        </div>
        <div style="display:flex;gap:10px;">
          <button id="dashBtnCreateWorld" class="btn-emerald">+ Create New World Card</button>
          <button id="dashBtnAgentMgr">🤖 Agent Manager</button>
        </div>
      </div>

      <!-- SECTION 1: ONGOING ROLEPLAY CHATS (Sessions running on a World Card) -->
      <section>
        <div class="section-heading">
          <span>💬 Ongoing Roleplay Chats (${ongoing.length})</span>
          <span style="font-size:11px;text-transform:none;color:var(--text-dim);">Active Chat Runs instantiated from a World Card</span>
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
                        <span class="pill-tag emerald">● Active Chat · Turn #${w.turnCount}</span>
                        <span class="small-muted">🕛 ${w.ingameDatetime}</span>
                      </div>
                      <div class="tile-title">${w.chatTitle || w.name}</div>
                      <div class="small-muted">🌍 World Card: <strong>${w.name}</strong> · 📍 ${w.location}</div>
                      <div class="tile-meta" style="margin-top:4px;">
                        <span class="pill-tag">Protagonist: ${w.protagonistName} (${w.protagonistFaceclaim})</span>
                        <span class="pill-tag">${w.npcCount} Characters</span>
                      </div>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                      <button class="btn-emerald btn-resume-world" data-world-id="${w.id}" style="flex:1;min-width:130px;justify-content:center;">▶ Resume Chat</button>
                      <button class="btn-branch-world" data-world-id="${w.id}" title="Fork / Branch this chat at Turn #${w.turnCount}">🌿 Branch</button>
                      <button class="btn-delete-rp-world" data-world-id="${w.id}" style="color:#f87171;" title="Delete this ongoing roleplay chat">🗑️ Delete Chat</button>
                    </div>
                  </div>`
                  )
                  .join("")}
              </div>`
            : `<div class="panel-card" style="align-items:center;text-align:center;padding:28px;">
                <div style="font-size:15px;font-weight:500;color:var(--text-secondary);">No active roleplay chats running</div>
                <div class="small-muted" style="max-width:520px;">Choose any reusable World Card template below and click "➕ Start New Chat" to launch a Visual Novel roleplay session.</div>
              </div>`
        }
      </section>

      <!-- SECTION 2: REUSABLE WORLD CARD TEMPLATES -->
      <section>
        <div class="section-heading">
          <span>🌍 Reusable World Card Templates (${worldCards.length})</span>
          <button id="dashBtnManageWorlds" style="font-size:11px;padding:4px 10px;">Open World Cards Library →</button>
        </div>
        ${
          worldCards.length
            ? `<div class="grid-cards">
                ${worldCards
                  .map(
                    (wc) => `
                  <div class="world-card-tile">
                    <div style="display:flex;flex-direction:column;gap:10px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;">
                        <div class="tile-title">${wc.name}</div>
                        <span class="pill-tag">Reusable Card · v${wc.version || "1.0"}</span>
                      </div>
                      <div class="tile-desc">${wc.description}</div>
                      <div class="tile-meta">
                        <span class="pill-tag emerald">🎭 ${wc.protagonist?.name} (${wc.protagonist?.faceclaim})</span>
                        <span class="pill-tag">📖 ${(wc.lorebooks || []).length} Lorebook(s)</span>
                        <span class="pill-tag">💬 ${wc.activeChatCount || 0} Active Chat(s)</span>
                      </div>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                      <button class="btn-emerald btn-start-fresh-world" data-card-id="${wc.id}" style="flex:1;min-width:140px;justify-content:center;">➕ Start New Chat</button>
                      <button class="btn-edit-world" data-card-id="${wc.id}">✏️ Edit World Card</button>
                      <button class="btn-delete-world-card-dash" data-card-id="${wc.id}" data-card-name="${(wc.name || "World Card").replace(/"/g, "&quot;")}" style="color:#f87171;">🗑️ Delete Card</button>
                    </div>
                  </div>`
                  )
                  .join("")}
              </div>`
            : `<div class="panel-card" style="align-items:center;text-align:center;padding:32px;">
                <div style="font-size:16px;font-weight:600;color:var(--text-primary);">Your World Card Library is empty</div>
                <div class="small-muted" style="max-width:540px;margin:6px 0 14px;">Click below to create a reusable, shareable World Card template with universe lore, protagonist base identity, and opening First Message.</div>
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
      const worldCardId = btn.getAttribute("data-card-id") || btn.getAttribute("data-world-id");
      vnViewingTurnIndex = null;
      appState = await api("/api/roleplay/start-new", "POST", { worldCardId, forceNewChat: true });
      setStatus(`➕ Started new chat from World Card "${appState.world.name}"`);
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
      setStatus(`🌿 Branched chat into "${appState.world.name}"`);
      switchView("vn");
    });
  });

  vp.querySelectorAll(".btn-delete-rp-world").forEach((btn) => {
    btn.addEventListener("click", () => {
      const worldId = btn.getAttribute("data-world-id");
      const targetSess = (appState.worlds || []).find((w) => w.id === worldId);
      const chatLabel = targetSess ? `${targetSess.name} (${targetSess.branchName || targetSess.id})` : worldId;
      openConfirmDeleteModal({
        title: "Delete Ongoing Roleplay Chat?",
        message: `Are you sure you want to delete the ongoing roleplay chat "${chatLabel}"? (Your reusable World Card template will remain safe.)`,
        onConfirm: async () => {
          appState = await api("/api/roleplay/delete", "POST", { worldId });
          setStatus("🗑️ Deleted ongoing roleplay chat");
          renderAll();
        },
      });
    });
  });

  vp.querySelectorAll(".btn-delete-world-card-dash").forEach((btn) => {
    btn.addEventListener("click", () => {
      const worldId = btn.getAttribute("data-card-id");
      const cardName = btn.getAttribute("data-card-name") || "this World Card";
      openConfirmDeleteModal({
        title: "Delete World Card?",
        message: `Are you sure you want to delete the World Card "${cardName}" and any playthroughs linked to it?`,
        onConfirm: async () => {
          appState = await api("/api/world/delete", "POST", { worldId });
          setStatus(`🗑️ Deleted World Card "${cardName}"`);
          renderAll();
        },
      });
    });
  });

  vp.querySelectorAll(".btn-edit-world").forEach((btn) => {
    btn.addEventListener("click", async () => {
      editingWorldCardId = btn.getAttribute("data-card-id") || btn.getAttribute("data-world-id");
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
let isTurnInFlight = false;
let floatingAnCollapsed = false;
let floatingAnLeft = 18;
let floatingAnTop = 108;
let editingWorldCardId = null;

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
  const activatedLore = cp.activatedLorebookEntries || [];

  const loreBannerHtml = `
    <div class="panel-card" style="padding:12px 14px;border-color:rgba(16,185,129,0.35);gap:8px;flex-shrink:0;">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong style="font-size:13px;color:var(--accent-hover);">📖 Triggered World Info / Lorebook Entries Injected (${activatedLore.length})</strong>
        <span class="small-muted">Author's Note Injected @ Depth ${appState.authorsNoteDepth ?? 0}</span>
      </div>
      ${
        activatedLore.length
          ? `<div style="display:flex;flex-direction:column;gap:6px;">
              ${activatedLore
                .map(
                  (a) => `
                <div style="padding:8px 10px;border-radius:6px;background:var(--surface-1);border-left:3px solid var(--accent);font-size:12px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
                    <strong>[${a.bookName}] ${a.entry.comment}</strong>
                    <div style="display:flex;gap:6px;align-items:center;">
                      <span class="badge badge-emerald">🔑 Triggered by: ${a.matchedKey}</span>
                      <span class="badge">${a.insertionPositionLabel || `Pos ${a.entry.position}`} · ~${a.estimatedTokens} tok</span>
                    </div>
                  </div>
                  <div class="small-muted" style="margin-top:3px;"><strong>Trigger Source:</strong> ${a.triggerContextExcerpt || "Matched in recent context"}</div>
                  <div class="mono" style="margin-top:4px;font-size:11.5px;color:var(--text-primary);">${a.entry.content}</div>
                </div>`
                )
                .join("")}
            </div>`
          : `<div class="small-muted" style="font-size:12px;">No World Info / Lorebook entries triggered on this turn (or 0 entries attached). Open <strong>📖 Lorebooks</strong> to add keyword/constant entries.</div>`
      }
    </div>
  `;

  if (activePromptModalTab === "full") {
    body.innerHTML = `
      ${loreBannerHtml}
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;background:var(--surface-1);padding:10px 14px;border-radius:8px;border:1px solid var(--border-std);flex-shrink:0;">
        <div>
          <strong style="color:var(--accent-hover);">Complete Context Payload Sent to Chat Agent LLM</strong>
          <span class="small-muted" style="margin-left:10px;">Slots [1–3] Static Prefix + Slots [4–5] Present NPCs &amp; Top 5–7 Vector Memories + Slot [6] Chat History + Slots [7–9] Input, Variables, Visual Lock &amp; Post-History</span>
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
let activeOffscreenLocation = null;
let seenOffscreenEventIds = new Set();
let pendingConfirmDeleteCallback = null;
let lorebookEntryFilterQuery = "";
let lastVnTurnError = "";
let lastVnDraftText = "";
let cachedSystemLogs = [];
let systemLogsFilterQuery = "";

function logClientEvent(category, level, message, details = undefined) {
  fetch("/api/logs/client", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ category, level, message, details }),
  }).catch(() => {});
}

window.addEventListener("error", (ev) => {
  logClientEvent("UI-ERROR", "error", `Uncaught JS Error: ${ev.message} (${ev.filename}:${ev.lineno})`);
});

window.addEventListener("unhandledrejection", (ev) => {
  logClientEvent("UI-ERROR", "error", `Unhandled Promise Rejection: ${ev.reason?.message || ev.reason}`);
});

async function openSystemLogsModal() {
  const modal = document.getElementById("systemLogsModal");
  if (!modal) return;
  modal.classList.add("open");
  await refreshSystemLogsModalContent();
}

function closeSystemLogsModal() {
  const modal = document.getElementById("systemLogsModal");
  if (modal) modal.classList.remove("open");
}

async function refreshSystemLogsModalContent() {
  try {
    const resp = await api("/api/logs");
    cachedSystemLogs = resp.logs || [];
    renderSystemLogsModalContent();
  } catch {
    // ignore
  }
}

function renderSystemLogsModalContent() {
  const body = document.getElementById("systemLogsModalBody");
  const badge = document.getElementById("systemLogsCountBadge");
  if (!body) return;
  const q = (systemLogsFilterQuery || "").trim().toLowerCase();
  const filtered = q
    ? cachedSystemLogs.filter(
        (l) =>
          (l.category || "").toLowerCase().includes(q) ||
          (l.message || "").toLowerCase().includes(q) ||
          JSON.stringify(l.details || {}).toLowerCase().includes(q)
      )
    : cachedSystemLogs;

  if (badge) badge.textContent = `${filtered.length} / ${cachedSystemLogs.length} entries`;

  if (filtered.length === 0) {
    body.innerHTML = `<div class="small-muted" style="padding:24px;text-align:center;">No log entries match your filter.</div>`;
    return;
  }

  body.innerHTML = filtered
    .map((l) => {
      const color =
        l.level === "error"
          ? "#f87171"
          : l.level === "warn"
            ? "#fbbf24"
            : l.category.startsWith("LLM")
              ? "#38bdf8"
              : l.category.startsWith("IMAGE") || l.category.startsWith("VISUAL")
                ? "#c084fc"
                : "#34d399";
      return `
        <div style="background:#080b10;border:1px solid rgba(255,255,255,0.08);border-left:4px solid ${color};border-radius:8px;padding:9px 12px;font-size:12px;line-height:1.5;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div style="display:flex;align-items:center;gap:8px;">
              <span style="color:var(--text-muted);font-size:11px;">${(l.timestamp || "").slice(11, 23)}</span>
              <span class="badge" style="color:${color};border-color:${color}55;font-size:10.5px;">${l.category}</span>
              <strong style="color:var(--text-primary);">${(l.message || "").replace(/</g, "&lt;")}</strong>
            </div>
            <span class="badge" style="font-size:10px;">#${l.id}</span>
          </div>
          ${
            l.details
              ? `<pre style="margin:6px 0 0;padding:8px;background:#05070a;border-radius:6px;font-size:11px;color:#94a3b8;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow-y:auto;">${JSON.stringify(l.details, null, 2).replace(/</g, "&lt;")}</pre>`
              : ""
          }
        </div>
      `;
    })
    .join("");
}

function openConfirmDeleteModal({ title = "Confirm Deletion", message = "Are you sure you want to delete this item?", onConfirm }) {
  const modal = document.getElementById("confirmDeleteModal");
  const titleEl = document.getElementById("confirmDeleteTitle");
  const msgEl = document.getElementById("confirmDeleteMessage");
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
  pendingConfirmDeleteCallback = onConfirm;
  if (modal) modal.classList.add("open");
}

function closeConfirmDeleteModal() {
  const modal = document.getElementById("confirmDeleteModal");
  if (modal) modal.classList.remove("open");
  pendingConfirmDeleteCallback = null;
}

function getOffscreenEventsList() {
  return (appState?.events || []).filter((e) => e.scope === "offscreen");
}

function getOffscreenLocationsSummary() {
  const npcs = appState?.npcs || [];
  const offEvents = getOffscreenEventsList();
  const locMap = new Map();

  for (const n of npcs) {
    if (!n.location_state?.is_present && n.location_state?.current_location) {
      const loc = n.location_state.current_location;
      if (!locMap.has(loc)) {
        locMap.set(loc, { location: loc, npcs: [], events: [], unreadCount: 0 });
      }
      locMap.get(loc).npcs.push(n);
    }
  }

  for (const ev of offEvents) {
    const loc = ev.location || "Off-Screen World";
    if (!locMap.has(loc)) {
      locMap.set(loc, { location: loc, npcs: [], events: [], unreadCount: 0 });
    }
    const entry = locMap.get(loc);
    entry.events.push(ev);
    if (!seenOffscreenEventIds.has(ev.id)) {
      entry.unreadCount += 1;
    }
  }

  return Array.from(locMap.values());
}

function getTotalUnreadOffscreenBeatsCount() {
  return getOffscreenEventsList().filter((e) => !seenOffscreenEventIds.has(e.id)).length;
}

function openOffscreenWorldModal(initialLoc = null) {
  const modal = document.getElementById("offscreenWorldModal");
  if (!modal || !appState) return;
  const locSummaries = getOffscreenLocationsSummary();
  if (initialLoc) {
    activeOffscreenLocation = initialLoc;
  } else if (!activeOffscreenLocation || !locSummaries.some((l) => l.location === activeOffscreenLocation)) {
    activeOffscreenLocation = locSummaries[0]?.location || null;
  }
  // Mark events in the currently selected location as read when viewed
  if (activeOffscreenLocation) {
    for (const ev of getOffscreenEventsList()) {
      if (ev.location === activeOffscreenLocation) {
        seenOffscreenEventIds.add(ev.id);
      }
    }
  }
  renderOffscreenWorldModalContent();
  modal.classList.add("open");
}

function closeOffscreenWorldModal() {
  const modal = document.getElementById("offscreenWorldModal");
  if (modal) modal.classList.remove("open");
  renderAll();
}

function splitBeatAndRipple(content) {
  const raw = String(content || "");
  const m = raw.match(/^(.*?)\s*\[🌊\s*World Ripple:\s*(.+?)\]\s*$/s);
  if (m) {
    return { narrative: m[1].trim(), ripple: m[2].trim() };
  }
  return { narrative: raw, ripple: null };
}

function renderOffscreenWorldModalContent() {
  const container = document.getElementById("offscreenWorldModalBody");
  if (!container || !appState) return;
  const locSummaries = getOffscreenLocationsSummary();
  const totalUnread = getTotalUnreadOffscreenBeatsCount();
  const badge = document.getElementById("offscreenModalSummaryBadge");
  if (badge) {
    badge.textContent = `${locSummaries.length} Locations · ${getOffscreenEventsList().length} Beats${totalUnread > 0 ? ` · ${totalUnread} NEW` : ""}`;
  }

  const activeLocObj =
    locSummaries.find((l) => l.location === activeOffscreenLocation) ||
    locSummaries[0] || { location: "Off-Screen World", npcs: [], events: [], unreadCount: 0 };

  container.innerHTML = `
    <!-- LEFT SIDEBAR: OFF-SCREEN LOCATIONS DIRECTORY WITH UNMISTAKABLE SELECTED HIGHLIGHT & RED UNREAD BADGES -->
    <div class="npc-social-sidebar" style="width:360px;gap:10px;padding:14px;">
      <div style="display:flex;justify-content:space-between;align-items:center;padding:2px 4px 6px;border-bottom:1px solid var(--border-subtle);">
        <div>
          <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:0.06em;color:#e9d5ff;">📍 World Locations (${locSummaries.length})</div>
          <div class="small-muted" style="font-size:11px;">Click a location below to inspect its beats</div>
        </div>
        <button id="btnAddOffscreenLocationModal" class="btn-emerald" style="padding:5px 10px;font-size:11.5px;">+ New Location</button>
      </div>
      ${locSummaries
        .map((loc) => {
          const isAct = loc.location === activeLocObj.location;
          return `
            <div class="offscreen-loc-card ${isAct ? "selected" : ""}" data-select-offloc="${loc.location.replace(/"/g, "&quot;")}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                <div style="font-size:13.5px;font-weight:700;line-height:1.35;color:${isAct ? "#6ee7b7" : "var(--text-primary)"};">
                  ${isAct ? "🎯 " : "📍 "}${loc.location}
                </div>
                <div style="display:flex;gap:5px;align-items:center;flex-shrink:0;">
                  ${
                    isAct
                      ? `<span class="offscreen-selected-pill">✓ SELECTED</span>`
                      : ""
                  }
                  ${
                    loc.unreadCount > 0
                      ? `<span class="unread-red-badge">🔴 ${loc.unreadCount} NEW</span>`
                      : `<span class="badge" style="font-size:10px;">${loc.events.length} beat${loc.events.length === 1 ? "" : "s"}</span>`
                  }
                </div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:2px;">
                ${
                  loc.npcs.length > 0
                    ? loc.npcs
                        .map(
                          (n) => `
                          <span style="display:inline-flex;align-items:center;gap:5px;background:rgba(0,0,0,0.45);border:1px solid rgba(168,85,247,0.35);border-radius:999px;padding:2px 8px 2px 3px;font-size:11px;color:#e9d5ff;">
                            <img src="${getDefaultNpcAvatarDataUrl(n)}" style="width:18px;height:18px;border-radius:50%;object-fit:cover;" />
                            ${n.name}
                          </span>`
                        )
                        .join("")
                    : `<span class="small-muted" style="font-size:11px;">👥 Autonomous World Sector</span>`
                }
              </div>
            </div>
          `;
        })
        .join("")}
    </div>

    <!-- MAIN FEED: SELECTED LOCATION HERO BANNER + STATIONED NPCS + SCENE BEATS -->
    <div class="npc-social-feed" style="padding:18px 22px;gap:16px;">
      <!-- SELECTED LOCATION HERO BANNER -->
      <div class="npc-social-banner" style="background:linear-gradient(135deg, rgba(16,185,129,0.16) 0%, rgba(168,85,247,0.18) 100%);border:1.5px solid rgba(16,185,129,0.45);">
        <div style="flex:1;display:flex;flex-direction:column;gap:12px;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">
            <div>
              <div style="font-size:11px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:#34d399;margin-bottom:4px;">
                🌐 OFF-SCREEN WORLD EXPLORER  ›  CURRENTLY VIEWING SELECTED LOCATION
              </div>
              <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                <h2 style="margin:0;font-size:22px;font-weight:800;color:#ffffff;">📍 ${activeLocObj.location}</h2>
                <span class="offscreen-selected-pill">✓ Active Location</span>
                <span class="badge badge-purple">${activeLocObj.events.length} Beat(s)</span>
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button id="btnSimulateBeatAtLoc" class="btn-emerald" style="padding:8px 15px;font-size:12.5px;">⚡ Simulate New Off-Screen Beat Here</button>
              <button id="btnPlayAllLocBeats" style="padding:8px 13px;font-size:12.5px;">🔊 Read Latest Beat Aloud</button>
            </div>
          </div>

          <!-- NPCS CURRENTLY STATIONED IN THIS LOCATION -->
          <div style="border-top:1px solid rgba(255,255,255,0.1);padding-top:10px;">
            <div class="field-label" style="color:#e9d5ff;margin-bottom:8px;">👥 NPCs Currently Stationed at "${activeLocObj.location}" (${activeLocObj.npcs.length})</div>
            ${
              activeLocObj.npcs.length === 0
                ? `<div class="small-muted">No named NPCs currently stationed here. Click <strong>+ New Location</strong> to station an NPC here.</div>`
                : `<div style="display:grid;grid-template-columns:repeat(auto-fill, minmax(300px, 1fr));gap:10px;">
                    ${activeLocObj.npcs
                      .map(
                        (n) => `
                        <div style="background:rgba(8,12,17,0.88);border:1px solid rgba(16,185,129,0.35);border-radius:10px;padding:11px 13px;display:flex;gap:11px;align-items:center;">
                          <img src="${getDefaultNpcAvatarDataUrl(n)}" style="width:48px;height:48px;border-radius:50%;object-fit:cover;border:2px solid #10b981;flex-shrink:0;" />
                          <div style="min-width:0;flex:1;">
                            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                              <strong style="font-size:13.5px;color:#ffffff;">${n.name}</strong>
                              <button class="btn-jump-npc-from-offscreen" data-npcid="${n.id}" style="padding:2px 8px;font-size:11px;">👤 Open Sheet</button>
                            </div>
                            <div class="small-muted" style="font-size:11px;">🎭 ${n.faceclaim} · ${n.age}y</div>
                            <div style="font-size:11.5px;color:#a7f3d0;margin-top:3px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">
                              🎯 <strong>Agenda:</strong> ${n.psychology?.private_agenda || "Autonomous operations"}
                            </div>
                          </div>
                        </div>
                      `
                      )
                      .join("")}
                  </div>`
            }
          </div>
        </div>
      </div>

      <!-- CHRONOLOGICAL OFF-SCREEN SCENE BEATS FOR THIS LOCATION -->
      <div class="panel-card" style="gap:12px;">
        <div class="panel-title">
          <span>🎬 Off-Screen Scene Beats, Dialogue &amp; World Ripples at "${activeLocObj.location}" (${activeLocObj.events.length})</span>
        </div>
        ${
          activeLocObj.events.length === 0
            ? `<div class="small-muted" style="padding:22px;text-align:center;background:var(--surface-1);border-radius:10px;">
                No off-screen beats recorded at <strong>${activeLocObj.location}</strong> yet. Click <strong>⚡ Simulate New Off-Screen Beat Here</strong> above or advance a turn in the roleplay!
              </div>`
            : `<div style="display:flex;flex-direction:column;gap:14px;">
                ${[...activeLocObj.events]
                  .reverse()
                  .map((ev) => {
                    const { narrative, ripple } = splitBeatAndRipple(ev.content);
                    const leadActor =
                      activeLocObj.npcs[0] ||
                      (appState.npcs || []).find((n) => (ev.present_npcs || []).includes(n.id));
                    return `
                      <div class="offscreen-beat-card">
                        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;border-bottom:1px solid rgba(255,255,255,0.07);padding-bottom:8px;">
                          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                            <span class="badge badge-purple">Beat #${ev.id} · Turn #${ev.turn_id}</span>
                            <span class="badge">⏳ ${ev.ingame_date}</span>
                            ${
                              ev.previous_event_id
                                ? `<span class="badge" style="color:#c084fc;">🔗 Continues from Beat #${ev.previous_event_id}</span>`
                                : ""
                            }
                            ${
                              leadActor
                                ? `<span class="badge badge-emerald">🗣️ ${leadActor.name}</span>`
                                : ""
                            }
                          </div>
                          <div style="display:flex;gap:6px;align-items:center;">
                            <button class="btn-emerald btn-read-offscreen-beat" data-ev-id="${ev.id}" style="padding:5px 12px;font-size:12px;">
                              🔊 Read Beat Aloud
                            </button>
                            <button class="btn-del-offscreen-beat" data-ev-id="${ev.id}" style="padding:5px 10px;font-size:11.5px;color:#f87171;">
                              🗑️ Delete
                            </button>
                          </div>
                        </div>

                        <div style="font-size:14.5px;line-height:1.72;color:var(--text-primary);white-space:pre-wrap;">${narrative}</div>

                        ${
                          ripple
                            ? `<div style="background:rgba(16,185,129,0.11);border:1px solid rgba(16,185,129,0.4);border-radius:8px;padding:9px 13px;font-size:13px;color:#6ee7b7;display:flex;align-items:center;gap:8px;">
                                <span>🌊 <strong>Causal World Ripple:</strong> ${ripple}</span>
                              </div>`
                            : ""
                        }
                      </div>
                    `;
                  })
                  .join("")}
              </div>`
        }
      </div>
    </div>
  `;

  // Bind sidebar location clicks
  container.querySelectorAll("[data-select-offloc]").forEach((card) => {
    card.addEventListener("click", () => {
      activeOffscreenLocation = card.getAttribute("data-select-offloc");
      for (const ev of getOffscreenEventsList()) {
        if (ev.location === activeOffscreenLocation) {
          seenOffscreenEventIds.add(ev.id);
        }
      }
      renderOffscreenWorldModalContent();
    });
  });

  // Bind Jump to NPC Profile
  container.querySelectorAll(".btn-jump-npc-from-offscreen").forEach((btn) => {
    btn.addEventListener("click", () => {
      const npcId = btn.getAttribute("data-npcid");
      closeOffscreenWorldModal();
      openNpcSocialModal(npcId);
    });
  });

  // Bind Simulate New Off-Screen Beat Here
  const btnSimHere = document.getElementById("btnSimulateBeatAtLoc");
  if (btnSimHere) {
    btnSimHere.addEventListener("click", async () => {
      btnSimHere.disabled = true;
      btnSimHere.textContent = "⏳ Simulating Scene, Dialogue & Ripple...";
      const resp = await api("/api/offscreen/simulate", "POST", {
        location: activeLocObj.location,
      });
      appState = resp.state;
      if (resp.event?.id) seenOffscreenEventIds.add(resp.event.id);
      setStatus(`🌐 Simulated new off-screen beat at "${activeLocObj.location}"`);
      renderOffscreenWorldModalContent();
    });
  }

  // Bind Add New Location & Actor
  const btnAddLoc = document.getElementById("btnAddOffscreenLocationModal");
  if (btnAddLoc) {
    btnAddLoc.addEventListener("click", async () => {
      const location = prompt("Enter new Off-Screen Location name:");
      if (!location || !location.trim()) return;
      const npcName = prompt("Name of the primary NPC stationed at this location:") || "";
      const faceclaim = npcName ? prompt(`Mandatory real actor/actress faceclaim for ${npcName}:`) || "" : "";
      const agenda = prompt("What is their private off-screen agenda at this location?", `Advance operations at ${location.trim()}`) || "";
      const resp = await api("/api/offscreen/simulate", "POST", {
        location: location.trim(),
        npcName: npcName.trim(),
        faceclaim: faceclaim.trim(),
        agenda: agenda.trim(),
      });
      appState = resp.state;
      activeOffscreenLocation = location.trim();
      if (resp.event?.id) seenOffscreenEventIds.add(resp.event.id);
      setStatus(`📍 Added off-screen location "${location.trim()}" & simulated opening beat!`);
      renderOffscreenWorldModalContent();
    });
  }

  // Bind Read Latest Beat Aloud
  const btnPlayLatest = document.getElementById("btnPlayAllLocBeats");
  if (btnPlayLatest) {
    btnPlayLatest.addEventListener("click", () => {
      const latestEv = activeLocObj.events.at(-1);
      if (!latestEv) return;
      const leadActor = activeLocObj.npcs[0];
      const { narrative, ripple } = splitBeatAndRipple(latestEv.content);
      speakTextWithVoiceConfig(
        `${narrative}${ripple ? ` World ripple: ${ripple}` : ""}`,
        leadActor?.voice_config,
        leadActor?.name || "Off-Screen Narrator"
      );
    });
  }

  // Bind Read Individual Beat Aloud
  container.querySelectorAll(".btn-read-offscreen-beat").forEach((btn) => {
    btn.addEventListener("click", () => {
      const evId = Number(btn.getAttribute("data-ev-id"));
      const ev = getOffscreenEventsList().find((e) => e.id === evId);
      if (!ev) return;
      const leadActor =
        activeLocObj.npcs[0] ||
        (appState.npcs || []).find((n) => (ev.present_npcs || []).includes(n.id));
      const { narrative, ripple } = splitBeatAndRipple(ev.content);
      speakTextWithVoiceConfig(
        `${narrative}${ripple ? ` World ripple: ${ripple}` : ""}`,
        leadActor?.voice_config,
        leadActor?.name || "Off-Screen Narrator"
      );
    });
  });

  // Bind Delete Off-Screen Beat (with Confirmation Modal!)
  container.querySelectorAll(".btn-del-offscreen-beat").forEach((btn) => {
    btn.addEventListener("click", () => {
      const evId = Number(btn.getAttribute("data-ev-id"));
      openConfirmDeleteModal({
        title: `Delete Off-Screen Beat #${evId}?`,
        message: `Are you sure you want to delete Off-Screen Beat #${evId} at "${activeLocObj.location}"?`,
        onConfirm: async () => {
          appState = await api("/api/event/delete", "POST", { id: evId });
          setStatus(`🗑️ Deleted Off-Screen Beat #${evId}`);
          renderOffscreenWorldModalContent();
        },
      });
    });
  });
}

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

  // Build unified character list with Protagonist at the top + all NPCs
  const protagAsSocialProfile = {
    id: "char_protagonist",
    isProtagonist: true,
    name: world.protagonist.name,
    age: v.custom?.protagonist_age ?? world.protagonist.age,
    gender: world.protagonist.gender,
    ethnicity: world.protagonist.ethnicity,
    faceclaim: world.protagonist.faceclaim,
    avatar_url: world.protagonist.avatar_url,
    physical: {
      height_build: world.protagonist.height_build,
      hair: world.protagonist.hair,
      eyes: world.protagonist.eyes,
      facial_features: world.protagonist.eyes,
      distinguishing_marks: world.protagonist.distinguishing_marks,
    },
    visual_state: {
      garments: world.protagonist.garments || [],
      accessories: world.protagonist.accessories || [],
      current_position: `at ${v.micro_location}`,
    },
    psychology: {
      bio: world.protagonist.description || `Protagonist of ${world.name}.`,
      personality: world.protagonist.personality || "",
      private_agenda: "Player-controlled Protagonist (Strict POV & Agency Lock)",
    },
    location_state: {
      current_location: v.micro_location,
      is_present: true,
    },
    memories: world.protagonist.memories || [],
    diary_entries: world.protagonist.diary_entries || [],
  };

  const allProfiles = [protagAsSocialProfile, ...npcs];

  if (badge) {
    const presentCount = npcs.filter((n) => n.location_state.is_present).length;
    badge.textContent = `1 Protagonist + ${npcs.length} NPCs (${presentCount} In Scene · ${npcs.length - presentCount} Off-Screen)`;
  }

  if (!activeSocialNpcId) {
    activeSocialNpcId = "char_protagonist";
  }
  const activeNpc = allProfiles.find((n) => n.id === activeSocialNpcId) || allProfiles[0] || null;

  const renderRosterItem = (npc) => {
    const isSel = activeNpc && npc.id === activeNpc.id;
    const avatarSrc = getDefaultNpcAvatarDataUrl(npc);
    const isPres = npc.location_state.is_present;
    const badgeLabel = npc.isProtagonist ? "⭐ Protag" : isPres ? "🟢 Scene" : "🟣 Off";
    return `
      <div class="npc-social-card-item ${isSel ? "active" : ""}" data-social-npc="${npc.id}">
        <img class="npc-avatar-thumb" src="${avatarSrc}" alt="${npc.name}" />
        <div style="min-width:0;flex:1;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <strong style="font-size:13px;color:var(--text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${npc.name}</strong>
            <span class="badge ${isPres ? "badge-emerald" : "badge-purple"}" style="font-size:10px;padding:1px 6px;">${badgeLabel}</span>
          </div>
          <div class="small-muted" style="font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">🎭 ${npc.faceclaim} · ${npc.age}y</div>
          <div class="small-muted" style="font-size:11px;color:var(--text-muted);">🧠 ${(npc.memories || []).length} mems · 📔 ${(npc.diary_entries || []).length} diaries</div>
        </div>
      </div>
    `;
  };

  let mainHtml = `<div class="small-muted" style="padding:30px;">No NPCs exist in this World Card yet. Click "+ Spawn New Character" on the left to add one.</div>`;

  if (activeNpc) {
    const avatarSrc = getDefaultNpcAvatarDataUrl(activeNpc);
    const detailedVisualLine =
      characterVisualDescriptions?.[activeNpc.isProtagonist ? "protagonist" : activeNpc.id] ||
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
        ${allProfiles.map(renderRosterItem).join("")}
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
      const name = prompt("Enter New Character Full Name:");
      if (!name) return;
      const faceclaim = prompt("Enter Mandatory Real Actor/Actress Faceclaim:") || "";
      appState = await api("/api/npc/crud", "POST", {
        action: "create",
        npc: {
          name,
          age: 30,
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
    btn.addEventListener("click", () => {
      const mid = Number(btn.getAttribute("data-mid"));
      openConfirmDeleteModal({
        title: `Delete Memory #${mid}?`,
        message: `Are you sure you want to delete Memory #${mid} from ${activeNpc.name}'s Hybrid Vector Memory Bank?`,
        onConfirm: async () => {
          appState = await api("/api/npc/memory/delete", "POST", {
            npcId: activeNpc.id,
            memoryId: mid,
          });
          setStatus(`🗑️ Deleted memory #${mid}`);
          renderAll();
          renderNpcSocialModalContent();
        },
      });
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
    btn.addEventListener("click", () => {
      const did = Number(btn.getAttribute("data-did"));
      openConfirmDeleteModal({
        title: `Delete Diary Entry #${did}?`,
        message: `Are you sure you want to delete 1st-Person Diary Entry #${did} for ${activeNpc.name}?`,
        onConfirm: async () => {
          appState = await api("/api/npc/diary/delete", "POST", {
            npcId: activeNpc.id,
            diaryId: did,
          });
          setStatus(`🗑️ Deleted diary entry #${did}`);
          renderAll();
          renderNpcSocialModalContent();
        },
      });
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
  const hasRealGeneratedImage = Boolean(bgImage && !bgImage.startsWith("data:image/svg+xml"));
  const activeProse = displayedTurn ? displayedTurn.assistant_prose : world.first_message;
  const activeSpeaker = displayedTurn
    ? `📖 Narrator (${presentNpcs.length} NPCs in scene)`
    : `📖 Opening Scene`;
  const anDepth = appState.authorsNoteDepth ?? 0;

  vp.innerHTML = `
    <div class="vn-stage ${vnUiHidden ? "ui-hidden" : ""}" id="vnStageRoot">
      <!-- FULL-SCREEN CENTERED GENERATED SCENE IMAGE (Never overflows, with blurred ambient edge fill) -->
      <img class="vn-backdrop-blur" src="${bgImage}" alt="" />
      <img class="vn-backdrop-img" id="vnSceneImg" src="${bgImage}" alt="Full-screen scene render" />

      <!-- ANIMATED STATIC SIGNAL OVERLAY WHEN NO GENERATED IMAGE IS PRESENT -->
      ${
        !hasRealGeneratedImage
          ? `<div class="vn-static-overlay" id="vnStaticOverlay"></div>
             <div class="vn-static-badge">
               <span class="wf-spinner" style="width:10px;height:10px;"></span>
               <span>📡 NO LIVE IMAGE — STATIC STANDBY FEED</span>
             </div>`
          : ""
      }

      <!-- DOCKED-LEFT FLOATING, RESIZABLE AUTHOR'S NOTE WINDOW (DEFAULT DEPTH 0, EMPTY TEXT BY DEFAULT) -->
      <div class="floating-author-note ${floatingAnCollapsed ? "collapsed" : ""}" id="floatingAuthorNoteWin" style="left:${floatingAnLeft}px;top:${floatingAnTop}px;">
        <div class="floating-an-header" id="floatingAnDragHandle" title="Drag to move · Resize bottom-right corner">
          <span style="font-size:12px;font-weight:700;color:var(--accent-hover);">✍️ Author's Note (Depth ${anDepth})</span>
          <div style="display:flex;align-items:center;gap:5px;">
            <button id="btnToggleFloatingAn" style="padding:2px 7px;font-size:11px;" title="Collapse / Expand Author's Note Window">
              ${floatingAnCollapsed ? "⤢ Open" : "—"}
            </button>
          </div>
        </div>
        ${
          !floatingAnCollapsed
            ? `<div class="floating-an-body">
                 <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                   <label class="field-label" style="margin:0;font-size:10.5px;">Inject @</label>
                   <select id="selFloatingAnDepth" style="flex:1;min-width:0;padding:3px 6px;font-size:11px;">
                     <option value="0" ${anDepth === 0 ? "selected" : ""}>Depth 0 (End of Context)</option>
                     <option value="1" ${anDepth === 1 ? "selected" : ""}>Depth 1 (1 Turn Back)</option>
                     <option value="2" ${anDepth === 2 ? "selected" : ""}>Depth 2 (2 Turns Back)</option>
                     <option value="4" ${anDepth === 4 ? "selected" : ""}>Depth 4 (4 Turns Back)</option>
                     <option value="-1" ${anDepth === -1 ? "selected" : ""}>Before Chat History</option>
                   </select>
                   <button id="btnSaveFloatingAn" class="btn-emerald" style="padding:3px 9px;font-size:11px;flex-shrink:0;">💾 Save</button>
                 </div>
                 <textarea id="txtFloatingAn" placeholder="Optional Author's Note / Director steering (empty by default)..." style="flex:1;width:100%;font-size:12px;resize:none;">${appState.authorsNote || ""}</textarea>
               </div>`
            : ""
        }
      </div>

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
            <button class="btn-vn-time" data-minutes="15" data-label="+15m" ${isTurnInFlight ? "disabled" : ""} style="padding:4px 8px;font-size:11.5px;">⏩ +15m</button>
            <button class="btn-vn-time" data-minutes="60" data-label="+1h" ${isTurnInFlight ? "disabled" : ""} style="padding:4px 8px;font-size:11.5px;">⏩ +1h</button>
            <button class="btn-vn-time" data-minutes="240" data-label="+4h Evening" ${isTurnInFlight ? "disabled" : ""} style="padding:4px 8px;font-size:11.5px;">🌆 +4h</button>
            <button class="btn-vn-time" data-minutes="540" data-label="Next Day (Diaries)" ${isTurnInFlight ? "disabled" : ""} style="padding:4px 8px;font-size:11.5px;">🌙 Next Day</button>
          </div>
        </div>

        <div class="vn-hud-pill">
          <button id="btnVnRegenImage" style="padding:5px 10px;font-size:12px;" title="Generate / Re-render full-scene background image on the fly">
            🎨 Render Scene Image
          </button>
          <button id="btnVnNpcNetwork" class="btn-emerald" style="padding:5px 10px;font-size:12px;" title="Open Social-Network Character Inspector (Profiles, Avatars, Hybrid Memories, Diaries)">
            👥 NPC Network (${npcs.length + 1})
          </button>
          <button id="btnVnOffscreenWorld" style="padding:5px 10px;font-size:12px;border-color:rgba(168,85,247,0.55);color:#e9d5ff;position:relative;" title="Open Off-Screen World Simulator (Autonomous Locations, Present NPCs, Spoken Dialogue Beats &amp; Ripples)">
            🌐 Off-Screen World (${getOffscreenLocationsSummary().length})
            ${
              getTotalUnreadOffscreenBeatsCount() > 0
                ? `<span class="unread-red-badge" style="margin-left:5px;">🔴 ${getTotalUnreadOffscreenBeatsCount()} NEW</span>`
                : ""
            }
          </button>
          <button id="btnVnInspectPrompt" style="padding:5px 10px;font-size:12px;" title="Inspect exactly what was sent and withheld from the LLM">
            🔍 Inspect Prompt
          </button>
          <button id="btnVnSystemLogs" style="padding:5px 10px;font-size:12px;border-color:rgba(56,189,248,0.45);color:#7dd3fc;" title="Open Live System, LLM, Agent, Image &amp; UI Telemetry Logs">
            📋 Logs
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

          ${
            isTurnInFlight
              ? `<div class="vn-sending-banner" id="vnSendingBanner">
                   <span class="wf-spinner"></span>
                   <span>Simulating World, Present NPCs (${presentNpcs.length}), Dynamic Off-Screen Locations &amp; Vector Memories via ${appState.providerSettings?.chatAgent?.provider?.toUpperCase() || "LLM"}...</span>
                 </div>`
              : ""
          }
          ${
            lastVnTurnError && !isTurnInFlight
              ? `<div style="background:rgba(220,38,38,0.18);border:1px solid #ef4444;border-radius:8px;padding:7px 12px;font-size:12px;color:#fca5a5;display:flex;justify-content:space-between;align-items:center;gap:8px;">
                   <span>⚠️ <strong>Turn Error:</strong> ${lastVnTurnError}</span>
                   <button id="btnDismissVnError" style="padding:2px 8px;font-size:11px;">✕</button>
                 </div>`
              : ""
          }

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
            <textarea id="vnActionInput" rows="2" ${isTurnInFlight ? "disabled" : ""} placeholder="${isTurnInFlight ? "⏳ Waiting for simulation response..." : "What do you do? (Enter to Send · Shift+Enter for New Line)..."}" autocomplete="off" style="flex:1;resize:none;line-height:1.4;">${lastVnDraftText}</textarea>
            <button id="btnVnSendAction" class="btn-emerald" ${isTurnInFlight ? "disabled" : ""} style="padding:9px 18px;display:inline-flex;align-items:center;gap:6px;">
              ${isTurnInFlight ? `<span class="wf-spinner"></span> Sending...` : `Send ⏎`}
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  // Bind Floating Author's Note Window (Drag, Collapse, Save, Depth)
  const btnToggleAn = document.getElementById("btnToggleFloatingAn");
  if (btnToggleAn) {
    btnToggleAn.addEventListener("click", (e) => {
      e.stopPropagation();
      floatingAnCollapsed = !floatingAnCollapsed;
      renderVisualNovelView(vp);
    });
  }
  const anDragHandle = document.getElementById("floatingAnDragHandle");
  const anWin = document.getElementById("floatingAuthorNoteWin");
  if (anDragHandle && anWin) {
    anDragHandle.addEventListener("mousedown", (e) => {
      if (e.target.tagName === "BUTTON") return;
      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const origLeft = floatingAnLeft;
      const origTop = floatingAnTop;
      const onMove = (ev) => {
        floatingAnLeft = Math.max(4, Math.min(window.innerWidth - 220, origLeft + (ev.clientX - startX)));
        floatingAnTop = Math.max(54, Math.min(window.innerHeight - 80, origTop + (ev.clientY - startY)));
        anWin.style.left = `${floatingAnLeft}px`;
        anWin.style.top = `${floatingAnTop}px`;
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  }
  const saveFloatingAnFn = async () => {
    const txtEl = document.getElementById("txtFloatingAn");
    const selEl = document.getElementById("selFloatingAnDepth");
    if (!txtEl || !selEl) return;
    appState = await api("/api/world/update", "POST", {
      authorsNote: txtEl.value,
      authorsNoteDepth: Number(selEl.value),
    });
    setStatus(`✍️ Saved Author's Note (Injected @ Depth ${appState.authorsNoteDepth ?? 0})`);
    renderVisualNovelView(vp);
  };
  const btnSaveAn = document.getElementById("btnSaveFloatingAn");
  if (btnSaveAn) btnSaveAn.addEventListener("click", saveFloatingAnFn);
  const selAnDepth = document.getElementById("selFloatingAnDepth");
  if (selAnDepth) selAnDepth.addEventListener("change", saveFloatingAnFn);

  const btnDismissErr = document.getElementById("btnDismissVnError");
  if (btnDismissErr) {
    btnDismissErr.addEventListener("click", () => {
      lastVnTurnError = "";
      renderVisualNovelView(vp);
    });
  }

  // Bind VN Stage controls with strict in-flight lock + spinner + full logging
  const submitVnAction = async () => {
    if (isTurnInFlight) {
      logClientEvent("UI-TURN", "warn", "Ignored Enter/Send because isTurnInFlight=true");
      return;
    }
    const inputEl = document.getElementById("vnActionInput");
    const text = (inputEl?.value || "").trim();
    if (!text) return;
    lastVnTurnError = "";
    lastVnDraftText = "";
    if (inputEl) inputEl.value = "";
    vnViewingTurnIndex = null;
    isTurnInFlight = true;
    logClientEvent("UI-TURN", "info", `User submitted turn action (${text.length} chars): "${text.slice(0, 100)}"`);
    setStatus("⏳ Simulating world, present NPCs, dynamic off-screen locations & memories...");
    renderVisualNovelView(vp);
    try {
      const resp = await api("/api/turn", "POST", { userInput: text });
      appState = resp.state;
      isTurnInFlight = false;
      setStatus(`✅ Turn #${appState.chatHistory.length} complete (+${resp.result.elapsedMinutes}m · ${resp.result.newEvents.filter((e) => e.scope === "offscreen").length} off-screen locations simulated)`);
      renderAll();

      // If live Graydient image rendering is running asynchronously in the background, poll once after 18s & 32s to refresh the scene image!
      if (appState.providerSettings?.imageProviderType !== "svg_preview") {
        setTimeout(async () => {
          try {
            const freshState = await api("/api/state");
            if (freshState.chatHistory?.at(-1)?.image_url !== appState.chatHistory?.at(-1)?.image_url) {
              appState = freshState;
              setStatus("🎨 1:1 Scene Image rendered & updated via Graydient!");
              if (currentView === "vn") renderVisualNovelView(vp);
            }
          } catch {}
        }, 18000);
      }

      if (autoReadTts) {
        const leadNpc = appState.npcs.find((n) => n.location_state.is_present);
        speakTextWithVoiceConfig(
          resp.result.turn.assistant_prose,
          leadNpc?.voice_config,
          leadNpc?.name || "Narrator"
        );
      }
    } catch (err) {
      isTurnInFlight = false;
      lastVnDraftText = text;
      lastVnTurnError = err.message || String(err);
      logClientEvent("UI-TURN-ERROR", "error", `Turn submission failed: ${lastVnTurnError}`);
      setStatus(`⚠️ Error sending turn: ${lastVnTurnError}`);
      renderAll();
    }
  };

  document.getElementById("btnVnSendAction").addEventListener("click", submitVnAction);
  document.getElementById("vnActionInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitVnAction();
    }
    // Shift+Enter naturally inserts a newline inside <textarea>!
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

  document.getElementById("btnVnDeleteRoleplay").addEventListener("click", () => {
    openConfirmDeleteModal({
      title: "Delete Current Roleplay Chat?",
      message: `Are you sure you want to delete this active roleplay chat for "${world.name}"? (Your reusable World Card template will remain safe.)`,
      onConfirm: async () => {
        stopSpeakingAudio();
        vnViewingTurnIndex = null;
        appState = await api("/api/roleplay/delete", "POST", { worldId: appState.activeWorldId });
        setStatus("🗑️ Deleted current roleplay playthrough");
        switchView("dashboard");
      },
    });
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

  const btnOffWorld = document.getElementById("btnVnOffscreenWorld");
  if (btnOffWorld) {
    btnOffWorld.addEventListener("click", () => {
      openOffscreenWorldModal();
    });
  }

  document.getElementById("btnVnInspectPrompt").addEventListener("click", () => {
    openPromptInspectorModal("full");
  });

  const btnVnLogs = document.getElementById("btnVnSystemLogs");
  if (btnVnLogs) {
    btnVnLogs.addEventListener("click", () => {
      openSystemLogsModal();
    });
  }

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
      if (isTurnInFlight) return;
      const minutes = Number(btn.getAttribute("data-minutes"));
      const label = btn.getAttribute("data-label");
      vnViewingTurnIndex = null;
      isTurnInFlight = true;
      setStatus(`⏩ Advancing time (${label}) & simulating 4–5 off-screen locations...`);
      renderVisualNovelView(vp);
      try {
        const resp = await api("/api/time/advance", "POST", { minutes, label });
        appState = resp.state;
        isTurnInFlight = false;
        renderAll();
        if (autoReadTts) {
          speakTextWithVoiceConfig(resp.result.turn.assistant_prose, null, "Narrator");
        }
      } catch (err) {
        isTurnInFlight = false;
        setStatus(`⚠️ Error advancing time: ${err.message || err}`);
        renderAll();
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
                      <button class="btn-speak-ev btn-emerald" data-ev-id="${ev.id}" style="padding:2px 8px;font-size:11px;" title="Read this event out loud via Local Piper Neural TTS">🔊 Read</button>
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

    body.querySelectorAll(".btn-speak-ev").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.getAttribute("data-ev-id"));
        const ev = events.find((e) => e.id === id);
        if (!ev) return;
        const leadActorId = (ev.present_npcs || [])[0];
        const actor = npcs.find((n) => n.id === leadActorId);
        speakTextWithVoiceConfig(
          `${ev.location ? `At ${ev.location}: ` : ""}${ev.content}`,
          actor?.voice_config || null,
          actor?.name || "World Narrator"
        );
      });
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
      btn.addEventListener("click", () => {
        const id = Number(btn.getAttribute("data-ev-id"));
        openConfirmDeleteModal({
          title: `Delete World Event #${id}?`,
          message: `Are you sure you want to delete Event #${id} from the chronological event ledger?`,
          onConfirm: async () => {
            appState = await api("/api/event/delete", "POST", { id });
            setStatus(`🗑️ Deleted Event #${id}`);
            renderInspectorDrawer();
          },
        });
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
              ? `<div style="border-top:1px solid var(--border-subtle);padding-top:8px;display:flex;flex-direction:column;gap:6px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;">
                    <span class="badge badge-purple">🟣 Off-Screen Beats (${t.offscreen_beats.length} Locations)</span>
                    <button class="btn-open-offscreen-hub-from-backlog" style="padding:2px 8px;font-size:10.5px;">🌐 Open Off-Screen Hub</button>
                  </div>
                  ${t.offscreen_beats
                    .map(
                      (b, bIdx) => `
                      <div style="background:rgba(168,85,247,0.08);border:1px solid rgba(168,85,247,0.3);border-radius:7px;padding:7px 9px;font-size:11.5px;line-height:1.5;color:var(--text-primary);display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                        <div style="flex:1;white-space:pre-wrap;">${b}</div>
                        <button class="btn-emerald btn-speak-backlog-beat" data-beat-text="${b.replace(/"/g, "&quot;")}" style="padding:2px 7px;font-size:10.5px;flex-shrink:0;">🔊 Read</button>
                      </div>`
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>`
        )
        .join("")}
    `;

    body.querySelectorAll(".btn-open-offscreen-hub-from-backlog").forEach((btn) => {
      btn.addEventListener("click", () => {
        openOffscreenWorldModal();
      });
    });

    body.querySelectorAll(".btn-speak-backlog-beat").forEach((btn) => {
      btn.addEventListener("click", () => {
        const txt = btn.getAttribute("data-beat-text") || "";
        const offNpc = (appState.npcs || []).find((n) => !n.location_state.is_present && txt.includes(n.name));
        speakTextWithVoiceConfig(txt, offNpc?.voice_config, offNpc?.name || "Off-Screen Narrator");
      });
    });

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
let draftWorldFormState = null;
let worldCardsMode = "list"; // "list" | "edit" | "create"

function renderWorldCardsManagerView(vp) {
  const { world, availableWorlds, lorebooksLibrary } = appState;
  const worldCards = appState.worldCardsLibrary || [];

  // MODE 1: REUSABLE WORLD CARDS LIBRARY LIST (Reusable, Shareable, Repeatable Blueprints — Separate from Active Chats!)
  if (worldCardsMode === "list") {
    vp.innerHTML = `
      <div class="manager-wrap">
        <div class="dash-header">
          <div>
            <h1 class="dash-title">🌍 Reusable World Cards Library</h1>
            <p class="dash-subtitle">A World Card is a reusable, shareable, repeatable blueprint. Start as many independent Roleplay Chats from a World Card as you want, or edit/export the card itself.</p>
          </div>
          <div style="display:flex;gap:10px;">
            <button id="btnOpenCreateWorldForm" class="btn-emerald">+ Create New World Card</button>
          </div>
        </div>

        ${
          worldCards.length === 0
            ? `<div class="panel-card" style="align-items:center;text-align:center;padding:36px;">
                <div style="font-size:17px;font-weight:600;">No World Cards Created Yet</div>
                <div class="small-muted" style="max-width:500px;margin:8px 0 16px;">Click below to open the World Card Creator and author your reusable universe blueprint, protagonist base identity (description &amp; personality), tracked variables, and opening scene.</div>
                <button id="btnEmptyCreateWorldCard" class="btn-emerald">+ Create Your First World Card</button>
              </div>`
            : `<div class="grid-cards">
                ${worldCards
                  .map(
                    (wc) => `
                  <div class="world-card-tile">
                    <div style="display:flex;flex-direction:column;gap:10px;">
                      <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                        <div class="tile-title">${wc.name}</div>
                        <span class="pill-tag emerald">Reusable Card · v${wc.version || "1.0"}</span>
                      </div>
                      <div class="tile-desc">${wc.description}</div>
                      ${
                        wc.protagonist?.description || wc.protagonist?.personality
                          ? `<div style="padding:8px 10px;border-radius:6px;background:var(--surface-1);border:1px solid var(--border);font-size:11.5px;line-height:1.45;">
                               <div><strong>🎭 ${wc.protagonist.name} (${wc.protagonist.faceclaim}):</strong> ${wc.protagonist.description || ""}</div>
                               ${wc.protagonist.personality ? `<div class="small-muted" style="margin-top:3px;"><strong>Personality:</strong> ${wc.protagonist.personality}</div>` : ""}
                             </div>`
                          : ""
                      }
                      <div class="tile-meta">
                        <span class="pill-tag emerald">🎭 ${wc.protagonist?.name} (${wc.protagonist?.faceclaim})</span>
                        <span class="pill-tag">📖 ${(wc.lorebooks || []).length} Lorebook(s)</span>
                        <span class="pill-tag">💬 ${wc.activeChatCount || 0} Active Chat(s)</span>
                      </div>
                    </div>
                    <div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap;">
                      <button class="btn-emerald btn-wc-start-new" data-card-id="${wc.id}" style="flex:1;min-width:140px;justify-content:center;" title="Spawn a brand-new Roleplay Chat using this World Card">
                        ➕ Start New Chat from Card
                      </button>
                      <button class="btn-wc-edit" data-card-id="${wc.id}" style="flex:0 0 auto;">✏️ Edit Card Blueprint</button>
                      <button class="btn-wc-export" data-card-id="${wc.id}" style="flex:0 0 auto;" title="Download shareable World Card JSON">📤 Export</button>
                      <button class="btn-wc-delete" data-card-id="${wc.id}" style="flex:0 0 auto;color:#f87171;">🗑️ Delete</button>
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
      draftWorldFormState = null;
      editingWorldCardId = null;
      worldCardsMode = "create";
      renderWorldCardsManagerView(vp);
    });

    const btnEmpty = document.getElementById("btnEmptyCreateWorldCard");
    if (btnEmpty) {
      btnEmpty.addEventListener("click", () => {
        draftCustomVars = [];
        draftWorldFormState = null;
        editingWorldCardId = null;
        worldCardsMode = "create";
        renderWorldCardsManagerView(vp);
      });
    }

    vp.querySelectorAll(".btn-wc-start-new").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const worldCardId = btn.getAttribute("data-card-id");
        vnViewingTurnIndex = null;
        appState = await api("/api/roleplay/start-new", "POST", { worldCardId, forceNewChat: true });
        setStatus(`➕ Started new chat from World Card "${appState.world.name}"`);
        switchView("vn");
      });
    });

    vp.querySelectorAll(".btn-wc-edit").forEach((btn) => {
      btn.addEventListener("click", () => {
        editingWorldCardId = btn.getAttribute("data-card-id");
        draftCustomVars = [];
        draftWorldFormState = null;
        worldCardsMode = "edit";
        renderWorldCardsManagerView(vp);
      });
    });

    vp.querySelectorAll(".btn-wc-export").forEach((btn) => {
      btn.addEventListener("click", () => {
        const cardId = btn.getAttribute("data-card-id");
        const wc = worldCards.find((c) => c.id === cardId);
        if (!wc) return;
        const blob = new Blob([JSON.stringify(wc, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${(wc.name || "world-card").replace(/[^a-z0-9_-]+/gi, "_")}.worldcard.json`;
        a.click();
        URL.revokeObjectURL(url);
      });
    });

    vp.querySelectorAll(".btn-wc-delete").forEach((btn) => {
      btn.addEventListener("click", () => {
        const worldId = btn.getAttribute("data-card-id");
        const wc = worldCards.find((c) => c.id === worldId);
        const cardName = wc?.name || worldId;
        openConfirmDeleteModal({
          title: "Delete World Card?",
          message: `Are you sure you want to delete the World Card "${cardName}" and any playthroughs linked to it?`,
          onConfirm: async () => {
            appState = await api("/api/world/delete", "POST", { worldId });
            setStatus(`🗑️ Deleted World Card "${cardName}"`);
            renderWorldCardsManagerView(vp);
          },
        });
      });
    });
    return;
  }

  // MODE 2: CREATE NEW OR EDIT EXISTING REUSABLE WORLD CARD
  const targetBlueprint =
    worldCardsMode === "edit"
      ? worldCards.find((c) => c.id === editingWorldCardId) || worldCards[0] || world
      : null;
  const isEditing = worldCardsMode === "edit" && Boolean(targetBlueprint);
  const editCard = isEditing ? targetBlueprint : null;
  const p = isEditing ? editCard.protagonist || {} : {};
  const v = isEditing
    ? editCard.tracked_variables || { ingame_datetime: "", day_of_week: "", custom: {} }
    : { ingame_datetime: "", day_of_week: "", custom: {} };

  if (!draftWorldFormState) {
    draftWorldFormState = {
      name: isEditing ? editCard.name || "" : "",
      ingame_datetime: isEditing ? v.ingame_datetime || "" : "",
      day_of_week: isEditing ? v.day_of_week || "" : "",
      macro_location: isEditing ? v.macro_location || "" : "",
      micro_location: isEditing ? v.micro_location || "" : "",
      weather: isEditing ? v.weather || "" : "",
      description: isEditing ? editCard.description || "" : "",
      world_rules: isEditing ? editCard.world_rules || "" : "",
      first_message: isEditing ? editCard.first_message || "" : "",
      protagonist_name: isEditing ? p.name || "" : "",
      pov_anchor: isEditing ? p.pov_anchor || "" : "",
      faceclaim: isEditing ? p.faceclaim || "" : "",
      gender: isEditing ? p.gender || "" : "",
      ethnicity: isEditing ? p.ethnicity || "" : "",
      height_build: isEditing ? p.height_build || "" : "",
      hair: isEditing ? p.hair || "" : "",
      eyes: isEditing ? p.eyes || "" : "",
      distinguishing_marks: isEditing ? p.distinguishing_marks || "" : "",
      protagonist_description: isEditing ? p.description || "" : "",
      protagonist_personality: isEditing ? p.personality || "" : "",
      attachedLorebookIds: isEditing
        ? (lorebooksLibrary || [])
            .filter((lb) => (editCard.lorebooks || []).some((b) => b.id === lb.id || b.name === lb.name))
            .map((lb) => lb.id)
        : [],
    };
  }
  const df = draftWorldFormState;

  if (isEditing && draftCustomVars.length === 0 && v.custom && Object.keys(v.custom).length > 0) {
    draftCustomVars = Object.entries(v.custom).map(([key, val]) => {
      const def = (editCard.variable_definitions || []).find((d) => d.key === `custom.${key}` || d.key === key);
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
          <h1 class="dash-title">${isEditing ? `✏️ Edit World Card: "${editCard.name}"` : "✨ Create New World Card"}</h1>
          <p class="dash-subtitle">Define your universe description, tracked variables, protagonist permanent identity, and opening First Message. The LLM will automatically generate Present NPCs, Off-Screen Locations, and Off-Screen Actors directly from your roleplay!</p>
        </div>
        <div style="display:flex;gap:10px;">
          ${
            isEditing
              ? `<button id="btnUpdateExistingWorld" class="btn-emerald">💾 Save Changes to "${editCard.name}"</button>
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
            <input id="nwName" value="${(df.name || "").replace(/"/g, "&quot;")}" placeholder="Enter world title..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Starting In-Game Date &amp; Time (DD-MM-YYYY, HH:MM)</label>
            <input id="nwDatetime" value="${(df.ingame_datetime || "").replace(/"/g, "&quot;")}" placeholder="DD-MM-YYYY, HH:MM (or leave blank to infer)" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Day of Week</label>
            <input id="nwDayOfWeek" value="${(df.day_of_week || "").replace(/"/g, "&quot;")}" placeholder="Monday, Tuesday, etc." style="width:100%;" />
          </div>
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Macro Location (City / Region / Country)</label>
            <input id="nwMacroLoc" value="${(df.macro_location || "").replace(/"/g, "&quot;")}" placeholder="City, region, or country..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Starting Micro Location (Room / Specific Spot)</label>
            <input id="nwMicroLoc" value="${(df.micro_location || "").replace(/"/g, "&quot;")}" placeholder="Specific room or starting spot..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Initial Scene Weather, Lighting &amp; Materials</label>
            <input id="nwWeather" value="${(df.weather || "").replace(/"/g, "&quot;")}" placeholder="Weather, lighting &amp; atmosphere..." style="width:100%;" />
          </div>
        </div>
        <div>
          <label class="field-label">World Description &amp; Premise</label>
          <textarea id="nwDesc" rows="3" style="width:100%;" placeholder="Describe the universe, setting history, tone, and overarching premise...">${df.description || ""}</textarea>
        </div>
        <div>
          <label class="field-label">World Simulation Rules &amp; Knowledge Gates</label>
          <textarea id="nwRules" rows="3" style="width:100%;" placeholder="Define setting laws, cultural baselines, or lore gates...">${df.world_rules || ""}</textarea>
        </div>
        <div>
          <label class="field-label">Opening First Message (Scene #0 Prose)</label>
          <textarea id="nwFirstMsg" rows="4" style="width:100%;" placeholder="Write the opening sensory scene that begins the roleplay...">${df.first_message || ""}</textarea>
        </div>
      </div>

      <!-- 2. PROTAGONIST PERMANENT BASE IDENTITY (NO STATIC AGE OR HARDCODED GARMENTS!) -->
      <div class="panel-card">
        <div class="panel-title">
          <span>2. 🎭 Protagonist Permanent Base Identity &amp; Faceclaim</span>
          <span class="pill-tag emerald">Age &amp; Garments Are Dynamic Variables — Not Hardcoded!</span>
        </div>
        <div class="small-muted">
          Only define the protagonist's permanent identity here. <strong>Age</strong> is a tracked variable that advances over time as dates/years pass, and <strong>Garments, Accessories, Present NPCs &amp; Off-Screen World Locations</strong> are extracted and generated automatically by the LLM from your World Description and Opening First Message.
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Protagonist Full Name</label>
            <input id="nwProtName" value="${(df.protagonist_name || "").replace(/"/g, "&quot;")}" placeholder="Protagonist full name..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">POV Anchor</label>
            <input id="nwPovAnchor" value="${(df.pov_anchor || "").replace(/"/g, "&quot;")}" placeholder="POV character name..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Mandatory Real-Actor Faceclaim</label>
            <input id="nwFaceclaim" value="${(df.faceclaim || "").replace(/"/g, "&quot;")}" placeholder="Real actor or actress name..." style="width:100%;" />
          </div>
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Gender</label>
            <input id="nwProtGender" value="${(df.gender || "").replace(/"/g, "&quot;")}" placeholder="Gender..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Ethnicity / Skin Color</label>
            <input id="nwProtEthnicity" value="${(df.ethnicity || "").replace(/"/g, "&quot;")}" placeholder="Ethnicity / skin tone..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Base Height &amp; Build</label>
            <input id="nwHeightBuild" value="${(df.height_build || "").replace(/"/g, "&quot;")}" placeholder="Height &amp; build..." style="width:100%;" />
          </div>
        </div>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Hair (Length, Colour &amp; Style)</label>
            <input id="nwHair" value="${(df.hair || "").replace(/"/g, "&quot;")}" placeholder="Hair length, style &amp; color..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Eyes</label>
            <input id="nwEyes" value="${(df.eyes || "").replace(/"/g, "&quot;")}" placeholder="Eye color &amp; shape..." style="width:100%;" />
          </div>
          <div>
            <label class="field-label">Permanent Distinguishing Marks / Scars</label>
            <input id="nwMarks" value="${(df.distinguishing_marks || "").replace(/"/g, "&quot;")}" placeholder="Distinguishing marks, glasses, or scars..." style="width:100%;" />
          </div>
        </div>
        <div class="form-grid-2" style="margin-top:8px;">
          <div>
            <label class="field-label">a) Protagonist Description / Backstory (Injected into Slot [2] Context)</label>
            <textarea id="nwProtDesc" rows="3" placeholder="Describe who the protagonist is, their background, upbringing, and role in the world..." style="width:100%;">${df.protagonist_description || ""}</textarea>
          </div>
          <div>
            <label class="field-label">b) Protagonist Personality &amp; Demeanor (Injected into Slot [2] Context)</label>
            <textarea id="nwProtPers" rows="3" placeholder="Describe the protagonist's temperament, traits, habits, and baseline demeanor..." style="width:100%;">${df.protagonist_personality || ""}</textarea>
          </div>
        </div>
      </div>

      <!-- 3. TRACKED VARIABLES & DYNAMIC STATE SCHEMA BUILDER -->
      <div class="panel-card">
        <div class="panel-title">
          <span>3. 📊 Tracked Variables (Extracted &amp; Updated Over Time by Agents)</span>
          <button id="btnAddCustomVarRow" type="button" class="btn">+ Add Custom Tracked Variable</button>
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

        <div id="customVarsBuilderList" style="display:flex;flex-direction:column;gap:10px;"></div>
      </div>

      <!-- 4. ATTACH LOREBOOKS FROM LIBRARY -->
      <div class="panel-card">
        <div class="panel-title">
          <span>4. 📖 Attach Lorebooks to This World Card</span>
          <button id="btnGoToLorebooksFromWorld" type="button" style="font-size:11.5px;padding:4px 10px;">Open Lorebook Studio →</button>
        </div>
        ${
          (lorebooksLibrary || []).length === 0
            ? `<div class="small-muted">No Lorebooks in your library yet. Go to <strong>📖 Lorebooks</strong> in the top navbar to create or import a SillyTavern Lorebook.</div>`
            : `<div style="display:flex;gap:12px;flex-wrap:wrap;">
                ${lorebooksLibrary
                  .map((lb) => {
                    const isAttached = (df.attachedLorebookIds || []).includes(lb.id);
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

  // Sync main form fields into draftWorldFormState on any input/change so nothing is ever lost!
  const syncDraftWorldFormFromDom = () => {
    if (!draftWorldFormState) return;
    draftWorldFormState.name = document.getElementById("nwName")?.value || "";
    draftWorldFormState.ingame_datetime = document.getElementById("nwDatetime")?.value || "";
    draftWorldFormState.day_of_week = document.getElementById("nwDayOfWeek")?.value || "";
    draftWorldFormState.macro_location = document.getElementById("nwMacroLoc")?.value || "";
    draftWorldFormState.micro_location = document.getElementById("nwMicroLoc")?.value || "";
    draftWorldFormState.weather = document.getElementById("nwWeather")?.value || "";
    draftWorldFormState.description = document.getElementById("nwDesc")?.value || "";
    draftWorldFormState.world_rules = document.getElementById("nwRules")?.value || "";
    draftWorldFormState.first_message = document.getElementById("nwFirstMsg")?.value || "";
    draftWorldFormState.protagonist_name = document.getElementById("nwProtName")?.value || "";
    draftWorldFormState.pov_anchor = document.getElementById("nwPovAnchor")?.value || "";
    draftWorldFormState.faceclaim = document.getElementById("nwFaceclaim")?.value || "";
    draftWorldFormState.gender = document.getElementById("nwProtGender")?.value || "";
    draftWorldFormState.ethnicity = document.getElementById("nwProtEthnicity")?.value || "";
    draftWorldFormState.height_build = document.getElementById("nwHeightBuild")?.value || "";
    draftWorldFormState.hair = document.getElementById("nwHair")?.value || "";
    draftWorldFormState.eyes = document.getElementById("nwEyes")?.value || "";
    draftWorldFormState.distinguishing_marks = document.getElementById("nwMarks")?.value || "";
    draftWorldFormState.protagonist_description = document.getElementById("nwProtDesc")?.value || "";
    draftWorldFormState.protagonist_personality = document.getElementById("nwProtPers")?.value || "";
    draftWorldFormState.attachedLorebookIds = Array.from(
      vp.querySelectorAll(".chk-attach-lb:checked")
    ).map((el) => el.value);
  };

  vp.querySelectorAll("input, textarea, select").forEach((el) => {
    el.addEventListener("input", syncDraftWorldFormFromDom);
    el.addEventListener("change", syncDraftWorldFormFromDom);
  });

  const btnBackToList = document.getElementById("btnBackToWorldsList");
  if (btnBackToList) {
    btnBackToList.addEventListener("click", () => {
      draftWorldFormState = null;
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

  // Re-render ONLY #customVarsBuilderList when adding/removing custom variables so the rest of the form is untouched!
  const renderCustomVarsListOnly = () => {
    const listEl = document.getElementById("customVarsBuilderList");
    if (!listEl) return;
    listEl.innerHTML =
      draftCustomVars.length === 0
        ? `<div class="small-muted" style="padding:10px;background:var(--surface-1);border-radius:6px;">No custom variables added yet. Click <strong>+ Add Custom Tracked Variable</strong> to define world-specific counters, flags, or custom qualitative ladders.</div>`
        : draftCustomVars
            .map(
              (cv, idx) => `
              <div class="form-grid-3" style="background:var(--surface-1);padding:10px;border-radius:8px;border:1px solid var(--border-subtle);align-items:end;">
                <div>
                  <label class="field-label">Variable Name / Key</label>
                  <input class="cv-key" data-idx="${idx}" value="${(cv.key || "").replace(/"/g, "&quot;")}" placeholder="Variable key..." style="width:100%;" />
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
                    <input class="cv-val" data-idx="${idx}" value="${(cv.initialValue || "").replace(/"/g, "&quot;")}" placeholder="Initial value..." style="flex:1;" />
                  </div>
                </div>
                <div style="display:flex;gap:6px;">
                  <div style="flex:1;">
                    <label class="field-label">Agent Update Rule</label>
                    <input class="cv-rule" data-idx="${idx}" value="${(cv.rule || "").replace(/"/g, "&quot;")}" placeholder="When should the Variable Agent update this?" style="width:100%;" />
                  </div>
                  <button type="button" class="btn-del-cv" data-idx="${idx}" style="color:#f87171;">✕</button>
                </div>
              </div>`
            )
            .join("");

    listEl.querySelectorAll("input, select").forEach((el) => {
      el.addEventListener("input", syncCustomVarsFromDom);
      el.addEventListener("change", syncCustomVarsFromDom);
    });

    listEl.querySelectorAll(".btn-del-cv").forEach((btn) => {
      btn.addEventListener("click", () => {
        syncCustomVarsFromDom();
        syncDraftWorldFormFromDom();
        const idx = Number(btn.getAttribute("data-idx"));
        const varKey = draftCustomVars[idx]?.key || `Variable #${idx + 1}`;
        openConfirmDeleteModal({
          title: `Delete Custom Variable "${varKey}"?`,
          message: `Are you sure you want to remove the tracked variable "${varKey}" from this World Card?`,
          onConfirm: () => {
            draftCustomVars.splice(idx, 1);
            renderCustomVarsListOnly();
          },
        });
      });
    });
  };

  renderCustomVarsListOnly();

  document.getElementById("btnAddCustomVarRow").addEventListener("click", () => {
    syncCustomVarsFromDom();
    syncDraftWorldFormFromDom();
    draftCustomVars.push({
      key: `custom_var_${draftCustomVars.length + 1}`,
      type: "number",
      initialValue: "0",
      rungs: "",
      rule: "Updated by Variable Agent when changed in scene.",
    });
    renderCustomVarsListOnly();
  });

  document.getElementById("btnGoToLorebooksFromWorld").addEventListener("click", () => {
    syncCustomVarsFromDom();
    syncDraftWorldFormFromDom();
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
    btn.addEventListener("click", () => {
      const worldId = btn.getAttribute("data-world-id");
      openConfirmDeleteModal({
        title: "Delete World Card?",
        message: `Are you sure you want to delete this World Card?`,
        onConfirm: async () => {
          draftCustomVars = [];
          appState = await api("/api/world/delete", "POST", { worldId });
          setStatus("🗑️ Deleted World Card");
          renderAll();
        },
      });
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
      ingame_datetime: document.getElementById("nwDatetime").value.trim(),
      day_of_week: document.getElementById("nwDayOfWeek").value.trim(),
      macro_location: document.getElementById("nwMacroLoc").value.trim(),
      micro_location: document.getElementById("nwMicroLoc").value.trim(),
      weather: document.getElementById("nwWeather").value.trim(),
      description: document.getElementById("nwDesc").value,
      world_rules: document.getElementById("nwRules").value,
      first_message: document.getElementById("nwFirstMsg").value,
      protagonist_name: document.getElementById("nwProtName").value.trim() || "Protagonist",
      pov_anchor: document.getElementById("nwPovAnchor").value.trim() || document.getElementById("nwProtName").value.trim() || "the protagonist",
      protagonist_description: document.getElementById("nwProtDesc").value.trim(),
      protagonist_personality: document.getElementById("nwProtPers").value.trim(),
      protagonist_faceclaim: document.getElementById("nwFaceclaim").value.trim(),
      protagonist_gender: document.getElementById("nwProtGender").value.trim(),
      protagonist_ethnicity: document.getElementById("nwProtEthnicity").value.trim(),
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
    draftWorldFormState = null;
    draftCustomVars = [];
    worldCardsMode = "list";
    appState = await api("/api/world/create", "POST", { ...payload, startImmediately: true });
    setStatus(`🌍 Created & launched World Card "${appState.world.name}"`);
    switchView("vn");
  });

  const btnUpdate = document.getElementById("btnUpdateExistingWorld");
  if (btnUpdate) {
    btnUpdate.addEventListener("click", async () => {
      btnUpdate.disabled = true;
      btnUpdate.textContent = "⏳ Saving World Card...";
      const payload = collectWorldFormPayload();
      draftWorldFormState = null;
      draftCustomVars = [];
      appState = await api("/api/world/update", "POST", {
        worldCardId: editCard.id,
        name: payload.name,
        description: payload.description,
        world_rules: payload.world_rules,
        first_message: payload.first_message,
        ingame_datetime: payload.ingame_datetime,
        day_of_week: payload.day_of_week,
        macro_location: payload.macro_location,
        micro_location: payload.micro_location,
        weather: payload.weather,
        protagonist: {
          name: payload.protagonist_name,
          pov_anchor: payload.pov_anchor,
          description: payload.protagonist_description,
          personality: payload.protagonist_personality,
          faceclaim: payload.protagonist_faceclaim,
          gender: payload.protagonist_gender,
          ethnicity: payload.protagonist_ethnicity,
          height_build: payload.height_build,
          hair: payload.hair,
          eyes: payload.eyes,
          distinguishing_marks: payload.distinguishing_marks,
        },
        variable_definitions: payload.variable_definitions,
        custom: payload.custom_variables,
        replaceCustom: true,
        attached_lorebook_ids: payload.attached_lorebook_ids,
      });
      worldCardsMode = "list";
      setStatus(`💾 Saved updates to World Card "${payload.name}"!`);
      renderAll();
    });
  }
}

// ============================================================================
// VIEW 4: SILLYTAVERN LOREBOOKS (WORLD INFO) MANAGER (Create / Rename / Select / Import / Edit)
// ============================================================================
let selectedLorebookEntryUid = null;

function renderLorebooksManagerView(vp) {
  const library = appState.lorebooksLibrary || [];
  const activeBook =
    library.find((b) => b.id === appState.activeLorebookId) || library[0] || null;
  const allEntries = activeBook ? Object.values(activeBook.entries || {}) : [];
  const q = (lorebookEntryFilterQuery || "").trim().toLowerCase();
  const entries = q
    ? allEntries.filter(
        (e) =>
          (e.comment || "").toLowerCase().includes(q) ||
          (e.content || "").toLowerCase().includes(q) ||
          (e.key || []).some((k) => k.toLowerCase().includes(q)) ||
          (e.keysecondary || []).some((k) => k.toLowerCase().includes(q))
      )
    : allEntries;
  const editingEntry =
    selectedLorebookEntryUid !== null && activeBook?.entries?.[String(selectedLorebookEntryUid)]
      ? activeBook.entries[String(selectedLorebookEntryUid)]
      : null;
  const constantCount = allEntries.filter((e) => e.constant).length;
  const keywordCount = allEntries.length - constantCount;

  vp.innerHTML = `
    <div class="manager-wrap">
      <!-- TOP STUDIO COMMAND HEADER -->
      <div class="npc-social-banner" style="padding:18px 22px;background:radial-gradient(circle at top right, rgba(16,185,129,0.16), rgba(17,22,28,0.96));">
        <div style="flex:1;display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;">
          <div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <h1 class="dash-title" style="margin:0;font-size:21px;">📖 WorldForge Lorebook Studio</h1>
              <span class="badge badge-emerald">${library.length} Book(s) in Library</span>
              ${
                activeBook
                  ? `<span class="badge">${allEntries.length} Total Entries (${constantCount} 🔵 Constant · ${keywordCount} 🟢 Keyword)</span>`
                  : ""
              }
            </div>
            <p class="dash-subtitle" style="margin-top:4px;">
              SillyTavern-Compatible World Info Engine — manage books, rename or export JSON, and craft keyword/constant lore entries with live trigger diagnostics.
            </p>
          </div>
          ${
            activeBook
              ? `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                  <button id="btnRenameActiveLorebook" class="btn" style="padding:7px 13px;">✏️ Rename "${activeBook.name}"</button>
                  <a href="/api/lorebook/export/${activeBook.id}" target="_blank" class="btn btn-emerald" style="text-decoration:none;padding:7px 13px;">⬇️ Export (.json)</a>
                  <button id="btnDeleteActiveLorebook" style="color:#f87171;padding:7px 13px;">🗑️ Delete Book</button>
                </div>`
              : ""
          }
        </div>
      </div>

      <!-- BOOK SWITCHER, RENAME INLINE BAR, CREATE & IMPORT CARDS -->
      <div class="grid-cards" style="grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));">
        <div class="panel-card" style="gap:10px;">
          <div class="panel-title">
            <span>📚 Active Lorebook Selector &amp; Quick Rename</span>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            <select id="selActiveLorebook" style="flex:1;font-weight:600;">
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
          ${
            activeBook
              ? `<div style="display:flex;gap:8px;align-items:center;">
                  <input id="renameLbInput" value="${(activeBook.name || "").replace(/"/g, "&quot;")}" placeholder="Rename active Lorebook..." style="flex:1;" />
                  <button id="btnSaveRenameLorebook" class="btn-emerald" style="white-space:nowrap;">✏️ Save Name</button>
                </div>`
              : ""
          }
          <div style="border-top:1px solid var(--border-subtle);padding-top:10px;display:flex;gap:8px;align-items:center;">
            <input id="newLbName" placeholder="New Lorebook Name (e.g., Hogwarts 1991 World Info)" style="flex:1;" />
            <button id="btnCreateNewLorebook" class="btn-emerald" style="white-space:nowrap;">+ Create Book</button>
          </div>
        </div>

        <div class="panel-card" style="gap:10px;">
          <div class="panel-title">
            <span>📥 Import SillyTavern World Info (.json)</span>
            <button id="btnImportLorebookJson" class="btn-emerald" style="padding:5px 12px;font-size:12px;">📥 Import Pasted JSON</button>
          </div>
          <div style="display:flex;gap:10px;align-items:center;">
            <input type="file" id="fileImportLorebook" accept=".json,application/json" style="flex:1;" />
          </div>
          <textarea id="lbImportJson" rows="2" style="width:100%;font-size:12px;" placeholder='Or paste SillyTavern JSON: {"name": "My Book", "entries": {"0": {"uid": 0, "key": ["..."], "content": "..."}}}'></textarea>
        </div>
      </div>

      ${
        activeBook
          ? `
        <!-- MODERN TWO-PANE LOREBOOK STUDIO -->
        <div class="lorebook-studio-grid">
          <!-- LEFT PANE: SEARCHABLE ENTRIES ROSTER -->
          <div class="panel-card" style="gap:10px;">
            <div class="panel-title">
              <span>🗂️ Entries in "${activeBook.name}" (${entries.length}/${allEntries.length})</span>
              <button id="btnNewBlankLbEntry" class="btn-emerald" style="font-size:11.5px;padding:5px 11px;">+ New Entry</button>
            </div>
            <div style="display:flex;gap:6px;">
              <input id="lbEntrySearchInput" value="${(lorebookEntryFilterQuery || "").replace(/"/g, "&quot;")}" placeholder="🔍 Filter entries by title, keyword, or lore text..." style="flex:1;font-size:12.5px;" />
              ${
                lorebookEntryFilterQuery
                  ? `<button id="btnClearLbFilter" style="padding:4px 8px;font-size:11.5px;">✕</button>`
                  : ""
              }
            </div>
            ${
              entries.length === 0
                ? `<div class="small-muted" style="padding:18px 10px;text-align:center;background:var(--surface-1);border-radius:8px;">
                    ${allEntries.length === 0 ? `This Lorebook has 0 entries yet. Fill out the Entry Editor on the right and click <strong>💾 Save Entry</strong>!` : `No entries match filter "${lorebookEntryFilterQuery}".`}
                  </div>`
                : `<div style="display:flex;flex-direction:column;gap:8px;max-height:560px;overflow-y:auto;padding-right:4px;">
                    ${entries
                      .map((e) => {
                        const isSel = editingEntry && editingEntry.uid === e.uid;
                        const posLabels = {
                          0: "Before World",
                          1: "After World",
                          2: "Top AN",
                          3: "Bottom AN",
                          4: `@Depth ${e.depth ?? 4}`,
                        };
                        return `
                          <div class="lorebook-entry-item ${isSel ? "active" : ""}" data-select-uid="${e.uid}">
                            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                              <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                                <span class="badge ${e.constant ? "badge-sky" : "badge-emerald"}" style="font-size:10px;">${e.constant ? "🔵 Constant" : "🟢 Keyword"}</span>
                                <strong style="font-size:13px;color:var(--text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${e.comment || `Entry #${e.uid}`}</strong>
                              </div>
                              <div style="display:flex;gap:5px;align-items:center;flex-shrink:0;">
                                <span class="badge" style="font-size:10px;" title="Insertion Order &amp; Position">Ord ${e.order} · ${posLabels[e.position] || "Slot [2]"}</span>
                                <button class="btn-del-lb-entry" data-uid="${e.uid}" data-comment="${(e.comment || `Entry #${e.uid}`).replace(/"/g, "&quot;")}" style="padding:2px 7px;font-size:11px;color:#f87171;" title="Delete Entry">🗑️</button>
                              </div>
                            </div>
                            <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:2px;">
                              ${
                                (e.key || []).length > 0
                                  ? (e.key || [])
                                      .slice(0, 6)
                                      .map((k) => `<span class="badge" style="font-size:10px;color:var(--accent-hover);border-color:rgba(16,185,129,0.3);">🔑 ${k}</span>`)
                                      .join("")
                                  : `<span class="badge badge-sky" style="font-size:10px;">Always Active (Constant)</span>`
                              }
                            </div>
                            <div class="small-muted" style="font-size:11.5px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-top:2px;">${e.content}</div>
                          </div>
                        `;
                      })
                      .join("")}
                  </div>`
            }
          </div>

          <!-- RIGHT PANE: ENTRY INSPECTOR & STRUCTURED EDITOR -->
          <div class="panel-card" style="gap:14px;">
            <div class="panel-title" style="border-bottom:1px solid var(--border-subtle);padding-bottom:10px;">
              <div>
                <div style="font-size:15px;font-weight:700;color:var(--text-primary);">
                  ${editingEntry ? `✏️ Editing Entry #${editingEntry.uid}: "${editingEntry.comment}"` : `✨ Create New Lore Entry in "${activeBook.name}"`}
                </div>
                <div class="small-muted" style="font-size:11.5px;margin-top:2px;">
                  ${editingEntry ? "Modify fields below and click Save Entry to update this entry in place." : "Fill in trigger keywords and lore content below, then click Save Entry."}
                </div>
              </div>
              <button id="btnAddLorebookEntry" class="btn-emerald" style="padding:8px 18px;font-size:13.5px;">💾 Save Entry</button>
            </div>

            <div class="form-grid-2">
              <div>
                <label class="field-label">Entry Title / Comment</label>
                <input id="lbComment" value="${editingEntry ? (editingEntry.comment || "").replace(/"/g, "&quot;") : ""}" placeholder="e.g. Vault 713 — Philosopher's Stone" style="width:100%;font-weight:600;" />
              </div>
              <div style="display:flex;align-items:flex-end;gap:12px;">
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;background:var(--surface-1);padding:8px 12px;border-radius:8px;border:1px solid var(--border-std);width:100%;">
                  <input type="checkbox" id="lbConstant" ${editingEntry?.constant ? "checked" : ""} />
                  <span style="font-size:12.5px;font-weight:600;color:#38bdf8;">🔵 Constant Entry (Always Injected Every Turn)</span>
                </label>
              </div>
            </div>

            <div style="background:var(--surface-1);padding:12px;border-radius:10px;border:1px solid var(--border-subtle);display:flex;flex-direction:column;gap:10px;">
              <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--accent-hover);">🔑 Activation Keywords &amp; Selective Matching</div>
              <div class="form-grid-2">
                <div>
                  <label class="field-label">Primary Trigger Keys (comma-separated or /regex/i)</label>
                  <input id="lbKeys" value="${editingEntry ? (editingEntry.key || []).join(", ").replace(/"/g, "&quot;") : ""}" placeholder="vault 713, gringotts, philosopher's stone" style="width:100%;" />
                </div>
                <div>
                  <label class="field-label">Secondary Keys &amp; Selective Gate</label>
                  <div style="display:flex;gap:6px;">
                    <input id="lbSecondaryKeys" value="${editingEntry ? (editingEntry.keysecondary || []).join(", ").replace(/"/g, "&quot;") : ""}" placeholder="optional secondary keys" style="flex:1;" />
                    <select id="lbSelectiveLogic">
                      <option value="0" ${editingEntry?.selectiveLogic === 0 ? "selected" : ""}>AND ANY</option>
                      <option value="1" ${editingEntry?.selectiveLogic === 1 ? "selected" : ""}>NOT ALL</option>
                      <option value="2" ${editingEntry?.selectiveLogic === 2 ? "selected" : ""}>NOT ANY</option>
                      <option value="3" ${editingEntry?.selectiveLogic === 3 ? "selected" : ""}>AND ALL</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>

            <div class="form-grid-2">
              <div>
                <label class="field-label">Insertion Order (100=World, 200=Location, 400=NPC)</label>
                <input id="lbOrder" type="number" value="${editingEntry ? editingEntry.order : 100}" style="width:100%;" />
              </div>
              <div>
                <label class="field-label">Prompt Injection Slot / Position</label>
                <select id="lbPosition" style="width:100%;">
                  <option value="0" ${editingEntry?.position === 0 ? "selected" : ""}>0 — Before World/Char Defs (Slot [2])</option>
                  <option value="1" ${!editingEntry || editingEntry?.position === 1 ? "selected" : ""}>1 — After World/Char Defs (Slot [2])</option>
                  <option value="2" ${editingEntry?.position === 2 ? "selected" : ""}>2 — Top of Author's Note (Slot [7])</option>
                  <option value="3" ${editingEntry?.position === 3 ? "selected" : ""}>3 — Bottom of Author's Note (Slot [7])</option>
                  <option value="4" ${editingEntry?.position === 4 ? "selected" : ""}>4 — @ Depth in Chat History</option>
                </select>
              </div>
            </div>

            <div>
              <label class="field-label">📜 Lore Entry Content (Injected into LLM Context when triggered)</label>
              <textarea id="lbContent" rows="8" placeholder="Write standalone present-tense factual world lore injected whenever primary/secondary keys match..." style="width:100%;line-height:1.55;">${editingEntry ? editingEntry.content : ""}</textarea>
            </div>
          </div>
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
      selectedLorebookEntryUid = null;
      appState = await api("/api/lorebook/select", "POST", { lorebookId: e.target.value });
      renderAll();
    });
  }

  // Bind Rename Lorebook (both inline input button and top header button)
  const submitRenameLorebook = async (newName) => {
    if (!activeBook || !newName || !newName.trim()) return;
    appState = await api("/api/lorebook/rename", "POST", {
      lorebookId: activeBook.id,
      name: newName.trim(),
    });
    setStatus(`✏️ Renamed Lorebook to "${newName.trim()}"`);
    renderAll();
  };

  const btnSaveRename = document.getElementById("btnSaveRenameLorebook");
  if (btnSaveRename && activeBook) {
    btnSaveRename.addEventListener("click", () => {
      const val = document.getElementById("renameLbInput")?.value || "";
      submitRenameLorebook(val);
    });
  }

  const btnRenameTop = document.getElementById("btnRenameActiveLorebook");
  if (btnRenameTop && activeBook) {
    btnRenameTop.addEventListener("click", () => {
      const nextName = prompt("Enter new name for this Lorebook:", activeBook.name);
      if (nextName && nextName.trim()) {
        submitRenameLorebook(nextName.trim());
      }
    });
  }

  // Bind Entry Search Filter
  const filterInput = document.getElementById("lbEntrySearchInput");
  if (filterInput) {
    filterInput.addEventListener("input", (e) => {
      lorebookEntryFilterQuery = e.target.value;
      renderLorebooksManagerView(vp);
      const el = document.getElementById("lbEntrySearchInput");
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }
  const btnClearFilter = document.getElementById("btnClearLbFilter");
  if (btnClearFilter) {
    btnClearFilter.addEventListener("click", () => {
      lorebookEntryFilterQuery = "";
      renderLorebooksManagerView(vp);
    });
  }

  document.getElementById("btnCreateNewLorebook").addEventListener("click", async () => {
    const name = document.getElementById("newLbName").value.trim() || "New Lorebook";
    selectedLorebookEntryUid = null;
    const resp = await api("/api/lorebook/create", "POST", { name });
    appState = resp.state;
    setStatus(`📖 Created & saved Lorebook "${resp.created.name}"`);
    renderAll();
  });

  const btnDelBook = document.getElementById("btnDeleteActiveLorebook");
  if (btnDelBook && activeBook) {
    btnDelBook.addEventListener("click", () => {
      openConfirmDeleteModal({
        title: `Delete Lorebook "${activeBook.name}"?`,
        message: `Are you sure you want to delete the Lorebook "${activeBook.name}" (${allEntries.length} entries) from your library?`,
        onConfirm: async () => {
          selectedLorebookEntryUid = null;
          appState = await api("/api/lorebook/delete", "POST", { lorebookId: activeBook.id });
          setStatus(`🗑️ Deleted Lorebook "${activeBook.name}"`);
          renderAll();
        },
      });
    });
  }

  const fileInput = document.getElementById("fileImportLorebook");
  if (fileInput) {
    fileInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      const parsed = JSON.parse(text);
      selectedLorebookEntryUid = null;
      const resp = await api("/api/lorebook/import", "POST", {
        name: file.name.replace(/\.json$/i, ""),
        lorebook: parsed,
      });
      appState = resp.state;
      setStatus(`📥 Imported & saved Lorebook "${resp.imported.name}"`);
      renderAll();
    });
  }

  document.getElementById("btnImportLorebookJson").addEventListener("click", async () => {
    const raw = document.getElementById("lbImportJson").value.trim();
    if (!raw) return;
    selectedLorebookEntryUid = null;
    const resp = await api("/api/lorebook/import", "POST", { lorebook: JSON.parse(raw) });
    appState = resp.state;
    setStatus(`📥 Imported & saved SillyTavern Lorebook "${resp.imported.name}"`);
    renderAll();
  });

  const btnNewBlank = document.getElementById("btnNewBlankLbEntry");
  if (btnNewBlank) {
    btnNewBlank.addEventListener("click", () => {
      selectedLorebookEntryUid = null;
      renderLorebooksManagerView(vp);
    });
  }

  vp.querySelectorAll(".lorebook-entry-item[data-select-uid]").forEach((item) => {
    item.addEventListener("click", (e) => {
      if (e.target.classList.contains("btn-del-lb-entry")) return;
      selectedLorebookEntryUid = Number(item.getAttribute("data-select-uid"));
      renderLorebooksManagerView(vp);
    });
  });

  const btnAddEntry = document.getElementById("btnAddLorebookEntry");
  if (btnAddEntry && activeBook) {
    btnAddEntry.addEventListener("click", async () => {
      const content = document.getElementById("lbContent").value.trim();
      if (!content) {
        alert("Please enter Entry Lore Content before saving.");
        return;
      }
      const payload = {
        lorebookId: activeBook.id,
        comment: document.getElementById("lbComment").value.trim() || "Lore Entry",
        key: document.getElementById("lbKeys").value.trim(),
        keysecondary: document.getElementById("lbSecondaryKeys").value.trim(),
        selectiveLogic: Number(document.getElementById("lbSelectiveLogic").value),
        order: Number(document.getElementById("lbOrder").value || 100),
        position: Number(document.getElementById("lbPosition").value || 1),
        content,
        constant: document.getElementById("lbConstant").checked,
      };
      if (editingEntry) {
        payload.uid = editingEntry.uid;
      }
      const resp = await api("/api/lorebook/entry", "POST", payload);
      appState = resp.state;
      selectedLorebookEntryUid = resp.entry.uid;
      setStatus(`💾 Saved entry "${resp.entry.comment}" in "${activeBook.name}"`);
      renderAll();
    });
  }

  vp.querySelectorAll(".btn-del-lb-entry").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const uid = Number(btn.getAttribute("data-uid"));
      const comment = btn.getAttribute("data-comment") || `Entry #${uid}`;
      openConfirmDeleteModal({
        title: `Delete Lorebook Entry "${comment}"?`,
        message: `Are you sure you want to delete entry "${comment}" (#${uid}) from "${activeBook.name}"?`,
        onConfirm: async () => {
          if (selectedLorebookEntryUid === uid) selectedLorebookEntryUid = null;
          appState = await api("/api/lorebook/entry/delete", "POST", {
            lorebookId: activeBook.id,
            uid,
          });
          setStatus(`🗑️ Deleted entry "${comment}"`);
          renderAll();
        },
      });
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
function renderProviderSettingsView(vp) {
  const ps = appState.providerSettings;
  vp.innerHTML = `
    <div class="manager-wrap">
      <div class="dash-header">
        <div>
          <h1 class="dash-title">🔌 API / Providers</h1>
          <p class="dash-subtitle">Configure text generation, image rendering, and voice services. Keys are stored locally and masked in the interface.</p>
        </div>
        <div class="settings-provider-actions">
          <button id="btnTestLlmConnection" type="button">Test text connection</button>
          <button id="btnSaveProviders" class="btn-emerald">Save settings</button>
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>1. LLM Text Generation (OpenRouter &amp; NanoGPT)</span>
          <div style="display:flex;gap:8px;align-items:center;">
            ${
              ps.hasNanoGptKey
                ? `<span class="badge badge-emerald">✅ NanoGPT configured</span>`
                : ""
            }
            ${
              ps.hasOpenRouterKey
                ? `<span class="badge badge-sky">✅ OpenRouter configured</span>`
                : ""
            }
          </div>
        </div>
        <label class="small-muted">
          <input type="checkbox" id="chkUseLiveLLM" ${ps.useLiveLLM ? "checked" : ""} />
          Enable Live External LLM Calls (When unchecked, uses built-in instant multi-agent simulation engine)
        </label>
        <div class="form-grid-3">
          <div>
            <label class="field-label">Active LLM Provider (Auto-Saves on Switch)</label>
            <select id="selLlmProvider" style="width:100%;">
              <option value="nanogpt" ${ps.chatAgent.provider === "nanogpt" ? "selected" : ""}>NanoGPT (Native API — https://nano-gpt.com/api/v1)</option>
              <option value="openrouter" ${ps.chatAgent.provider === "openrouter" ? "selected" : ""}>OpenRouter (Native + KV Prompt Caching)</option>
            </select>
          </div>
          <div>
            <label class="field-label">Chat / Narrator Model</label>
            <input id="inputChatModel" value="${ps.chatAgent.model}" placeholder="e.g. deepseek-ai/DeepSeek-V3-0324 or google/gemini-2.5-flash" style="width:100%;" />
          </div>
          <div>
            <label class="field-label">API Token ${(ps.chatAgent.provider === "nanogpt" && ps.hasNanoGptKey) || (ps.chatAgent.provider === "openrouter" && ps.hasOpenRouterKey) ? "(configured)" : ""}</label>
            <input id="inputLlmToken" type="password" value="${(ps.chatAgent.provider === "nanogpt" && ps.hasNanoGptKey) || (ps.chatAgent.provider === "openrouter" && ps.hasOpenRouterKey) ? "•••SET•••" : ""}" placeholder="Enter NanoGPT or OpenRouter token..." style="width:100%;" autocomplete="new-password" />
            ${(ps.chatAgent.provider === "nanogpt" && ps.hasNanoGptKey) || (ps.chatAgent.provider === "openrouter" && ps.hasOpenRouterKey) ? `<button id="btnClearLlmKey" type="button" class="btn-remove-key">Remove saved key</button>` : ""}
          </div>
        </div>
        <div id="llmConnectionTestResult" class="connection-test-result" role="status" aria-live="polite"></div>
        <p class="small-muted">Saved keys are kept separately by provider. Environment-variable keys must be removed from your startup environment.</p>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>2. Visual Novel Scene &amp; Portrait Renderer (Graydient AI v3 Workflows, fal.ai, Local ComfyUI)</span>
          <div style="display:flex;gap:8px;align-items:center;">
            ${
              ps.hasGraydientKey || ps.hasFalKey
                ? `<span class="badge badge-emerald">✅ Image key configured</span>`
                : `<span class="badge">No Image Key Saved Yet</span>`
            }
            <button id="btnFetchGraydientWorkflows" style="font-size:11.5px;padding:4px 10px;">🔄 Fetch Workflows</button>
            <button id="btnTestImageConnection" type="button">Test selected image provider</button>
            <button id="btnSaveImageProviderOnly" class="btn-emerald" style="font-size:11.5px;padding:4px 12px;">💾 Save Image Settings</button>
          </div>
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
            <label class="field-label">Graydient API Token ${ps.hasGraydientKey ? "(configured)" : ""}</label>
            <input id="inputGraydientApiKey" type="password" value="${ps.hasGraydientKey ? "•••SET•••" : ""}" placeholder="Enter Graydient token" style="width:100%;" autocomplete="new-password" />
            ${ps.hasGraydientKey ? `<button id="btnClearGraydientKey" type="button" class="btn-remove-key">Remove saved key</button>` : ""}
          </div>
          <div>
            <label class="field-label">fal.ai API Key ${ps.hasFalKey ? "(configured)" : ""}</label>
            <input id="inputFalApiKey" type="password" value="${ps.hasFalKey ? "•••SET•••" : ""}" placeholder="Enter fal.ai key" style="width:100%;" autocomplete="new-password" />
            ${ps.hasFalKey ? `<button id="btnClearFalKey" type="button" class="btn-remove-key">Remove saved key</button>` : ""}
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
          <input id="inputImageEndpoint" value="${ps.graydientWorkflow || ps.falEndpoint || "flux-dev"}" placeholder="e.g. flux-dev, fal-ai/flux-pro, or http://127.0.0.1:8188" style="width:100%;" />
        </div>
        <div id="imageConnectionTestResult" class="connection-test-result" role="status" aria-live="polite"></div>
        <p class="small-muted">Graydient workflow discovery and local ComfyUI status checks do not start a render. A fal.ai render may incur charges and is not started by this check.</p>
      </div>

      <div class="panel-card">
        <div class="panel-title">
          <span>3. Voice &amp; Auto-TTS (Piper TTS &amp; Inworld AI)</span>
          <button id="btnTestVoiceConnection" type="button">Test selected voice provider</button>
        </div>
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
        <div id="voiceConnectionTestResult" class="connection-test-result" role="status" aria-live="polite"></div>
        <p class="small-muted">The Piper check verifies the local executable and voice model. Inworld sample playback is not started by this test.</p>
      </div>
    </div>
  `;

  const showProviderTest = (element, result) => {
    if (!element) return;
    element.className = `connection-test-result ${result.ok ? "is-success" : "is-error"}`;
    if (result.ok) {
      element.textContent = result.workflowCount !== undefined
        ? `Connected — ${result.workflowCount} live workflows available. No render was started.`
        : result.elapsedMs !== undefined
          ? `Connected to ${result.provider}${result.model ? ` · ${result.model}` : ""} in ${result.elapsedMs} ms.`
          : `${result.provider} is available.`;
    } else {
      const messages = {
        missing_key: "Add and save a key for this provider before testing.",
        offline_test_mode: "Provider checks are disabled in isolated offline test mode.",
        cooldown: `Please wait ${Math.ceil((result.retryAfterMs || 0) / 1000)} seconds before testing this provider again.`,
        missing_model: "Choose a model before testing.",
        invalid_endpoint: "Enter a valid local ComfyUI address.",
        local_endpoint_only: "For safety, this test only accepts a local ComfyUI address.",
        provider_error: "The provider rejected the test. Check the key, model, and provider status.",
        network_error: "Could not reach the provider. Check your network and try again.",
        service_missing: "The local Piper executable or voice model was not found.",
        unsupported_test: "This provider has no non-billable connection test yet.",
        empty_response: "The provider connected but returned an empty response.",
      };
      element.textContent = messages[result.code] || "Connection test failed.";
    }
  };

  const runProviderTest = async (button, resultElement, provider, extra = {}) => {
    if (!button || !resultElement) return;
    const previousLabel = button.textContent;
    button.disabled = true;
    button.textContent = "Testing…";
    resultElement.className = "connection-test-result";
    resultElement.textContent = ["openrouter", "nanogpt"].includes(provider)
      ? "Testing with one short text request; the provider may charge for it."
      : provider === "fal"
        ? "A fal.ai connection check requires an explicit render; no render was started."
        : "Checking the connection without starting image or voice generation.";
    try {
      const result = await api("/api/providers/test", "POST", { provider, ...extra });
      showProviderTest(resultElement, result);
    } catch {
      resultElement.className = "connection-test-result is-error";
      resultElement.textContent = "The local test request failed. Check the server and try again.";
    } finally {
      button.disabled = false;
      button.textContent = previousLabel;
    }
  };

  const btnTestLlm = document.getElementById("btnTestLlmConnection");
  btnTestLlm?.addEventListener("click", () => {
    const apiKey = document.getElementById("inputLlmToken").value.trim();
    const extra = {
      model: document.getElementById("inputChatModel").value.trim(),
      ...(apiKey && apiKey !== "•••SET•••" ? { apiKey } : {}),
    };
    runProviderTest(btnTestLlm, document.getElementById("llmConnectionTestResult"), document.getElementById("selLlmProvider").value, extra);
  });

  const btnTestImage = document.getElementById("btnTestImageConnection");
  btnTestImage?.addEventListener("click", () => {
    const provider = document.getElementById("selImageProvider").value;
    const graydientKey = document.getElementById("inputGraydientApiKey").value.trim();
    const extra = provider === "graydient"
      ? (graydientKey && graydientKey !== "•••SET•••" ? { apiKey: graydientKey } : {})
      : provider === "comfyui"
        ? { endpoint: document.getElementById("inputImageEndpoint").value.trim() }
        : {};
    runProviderTest(btnTestImage, document.getElementById("imageConnectionTestResult"), provider, extra);
  });

  const btnTestVoice = document.getElementById("btnTestVoiceConnection");
  btnTestVoice?.addEventListener("click", () => {
    runProviderTest(btnTestVoice, document.getElementById("voiceConnectionTestResult"), document.getElementById("selTtsEngine").value);
  });

  const clearSavedProviderKey = async (flag, providerLabel) => {
    if (!window.confirm(`Remove the saved ${providerLabel} key? If it is also supplied through an environment variable, remove it there separately.`)) return;
    try {
      appState = await api("/api/providers/update", "POST", { [flag]: true });
      setStatus(`Removed saved ${providerLabel} key`);
      renderAll();
    } catch {
      setStatus(`Could not remove the saved ${providerLabel} key`);
    }
  };
  document.getElementById("btnClearLlmKey")?.addEventListener("click", () => {
    const provider = document.getElementById("selLlmProvider").value;
    clearSavedProviderKey(provider === "nanogpt" ? "clearNanoGptKey" : "clearOpenRouterKey", provider === "nanogpt" ? "NanoGPT" : "OpenRouter");
  });
  document.getElementById("btnClearGraydientKey")?.addEventListener("click", () => clearSavedProviderKey("clearGraydientKey", "Graydient"));
  document.getElementById("btnClearFalKey")?.addEventListener("click", () => clearSavedProviderKey("clearFalKey", "fal.ai"));

  const selGrayWf = document.getElementById("selGraydientWorkflow");
  if (selGrayWf) {
    selGrayWf.addEventListener("change", () => {
      document.getElementById("inputImageEndpoint").value = selGrayWf.value;
    });
  }

  const btnFetchGrayWf = document.getElementById("btnFetchGraydientWorkflows");
  if (btnFetchGrayWf) {
    btnFetchGrayWf.addEventListener("click", async () => {
      const originalLabel = btnFetchGrayWf.textContent;
      btnFetchGrayWf.disabled = true;
      btnFetchGrayWf.textContent = "Fetching…";
      const keyVal = document.getElementById("inputGraydientApiKey").value.trim();
      try {
        const resp = await api("/api/graydient/workflows", "POST", { apiKey: keyVal });
        appState = resp.state || appState;
        const workflowSelect = document.getElementById("selGraydientWorkflow");
        if (workflowSelect) {
          const currentValue = workflowSelect.value || appState.providerSettings.graydientWorkflow;
          workflowSelect.replaceChildren();
          for (const workflow of resp.workflows || []) {
            const option = document.createElement("option");
            option.value = workflow.slug;
            option.textContent = `/${workflow.slug} — ${workflow.name}`;
            option.selected = workflow.slug === currentValue;
            workflowSelect.append(option);
          }
        }
        setStatus(`Loaded ${resp.workflows.length} Graydient workflows (${resp.source === "live_api" ? "live account" : "curated catalog"})`);
      } catch {
        setStatus("Could not fetch Graydient workflows. Check the saved key and connection.");
      } finally {
        btnFetchGrayWf.disabled = false;
        btnFetchGrayWf.textContent = originalLabel;
      }
    });
  }

  const saveProvidersFn = async () => {
    defaultTtsEngine = document.getElementById("selTtsEngine").value;
    autoReadTts = document.getElementById("chkAutoReadTts").checked;
    const tokenVal = document.getElementById("inputLlmToken").value.trim();
    const graydientKeyVal = document.getElementById("inputGraydientApiKey").value.trim();
    const falKeyVal = document.getElementById("inputFalApiKey").value.trim();
    const imgEndpointVal = document.getElementById("inputImageEndpoint").value.trim();
    let selImgType = document.getElementById("selImageProvider").value;
    if (graydientKeyVal && graydientKeyVal !== "•••SET•••" && selImgType === "svg_preview") {
      selImgType = "graydient";
    } else if (falKeyVal && falKeyVal !== "•••SET•••" && selImgType === "svg_preview") {
      selImgType = "fal";
    }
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
    if (tokenVal && tokenVal !== "•••SET•••") payload.chatAgent["api" + "Key"] = tokenVal;
    if (graydientKeyVal && graydientKeyVal !== "•••SET•••") payload.graydientApiKey = graydientKeyVal;
    if (falKeyVal && falKeyVal !== "•••SET•••") payload.falApiKey = falKeyVal;
    appState = await api("/api/providers/update", "POST", payload);
    setStatus(`🔌 Saved & Persisted API Keys · Image Renderer: ${appState.providerSettings.imageProviderType.toUpperCase()}`);
    renderAll();
  };

  document.getElementById("btnSaveProviders").addEventListener("click", saveProvidersFn);
  const selProvEl = document.getElementById("selLlmProvider");
  if (selProvEl) {
    selProvEl.addEventListener("change", () => {
      saveProvidersFn();
    });
  }
  const btnSaveImgOnly = document.getElementById("btnSaveImageProviderOnly");
  if (btnSaveImgOnly) {
    btnSaveImgOnly.addEventListener("click", saveProvidersFn);
  }
}

// ============================================================================
// VIEW 7: SETTINGS (VN Appearance, Author's Note & Sampling)
// ============================================================================
const APPEARANCE_COLOR_FIELDS = [
  { key: "canvas", label: "App background", pair: "main text" },
  { key: "panel", label: "Panel / card surface", pair: "secondary text" },
  { key: "elevated", label: "Elevated surface", pair: "primary text" },
  { key: "dialog", label: "Dialog / modal surface", pair: "primary text" },
  { key: "dialogBackdrop", label: "Dialog backdrop", pair: "dialog surface" },
  { key: "input", label: "Input surface", pair: "input text" },
  { key: "inputBorder", label: "Input / panel border", pair: "surface" },
  { key: "textPrimary", label: "Primary text", pair: "app background" },
  { key: "textSecondary", label: "Secondary text", pair: "panel surface" },
  { key: "textMuted", label: "Muted text", pair: "panel surface" },
  { key: "textDim", label: "Metadata text", pair: "panel surface" },
  { key: "accent", label: "Emphasis / accent", pair: "automatic button text" },
  { key: "accentHover", label: "Emphasis hover", pair: "interactive states" },
  { key: "dialogueSurface", label: "Roleplay dialogue surface", pair: "dialogue text" },
  { key: "dialogueText", label: "Roleplay dialogue text", pair: "dialogue surface" },
  { key: "speakerText", label: "Speaker / highlighted text", pair: "dialogue surface" },
  { key: "focusRing", label: "Keyboard focus ring", pair: "focused controls" },
];

function saveAppearanceAndApply(preferences) {
  let storage = null;
  try {
    storage = window.localStorage;
  } catch {
    // Preferences still apply for this session when browser storage is blocked.
  }
  const result = appearanceModule.saveAppearancePreferences(storage, preferences);
  appearancePreferences = result.preferences;
  appearancePreferencesPersisted = result.persisted;
  appearanceModule.applyAppearancePreferences(document.documentElement, appearancePreferences);
  return result.persisted;
}

function renderSettingsView(vp) {
  if (!["providers", "appearance", "roleplay"].includes(activeSettingsTab)) activeSettingsTab = "providers";
  vp.innerHTML = `
    <div class="manager-wrap settings-manager">
      <div class="dash-header settings-page-header">
        <div>
          <h1 class="dash-title">⚙️ Settings</h1>
          <p class="dash-subtitle">Configure connections, presentation, and active-session steering.</p>
        </div>
        <span class="settings-local-note">Appearance preferences use browser-local storage</span>
      </div>
      <div class="settings-layout">
        <nav class="settings-section-nav" role="tablist" aria-label="Settings sections">
          <button id="settingsTabProviders" type="button" role="tab" data-settings-tab="providers" aria-controls="settingsTabContent" aria-selected="${activeSettingsTab === "providers"}" tabindex="${activeSettingsTab === "providers" ? "0" : "-1"}">🔌 API / Providers</button>
          <button id="settingsTabAppearance" type="button" role="tab" data-settings-tab="appearance" aria-controls="settingsTabContent" aria-selected="${activeSettingsTab === "appearance"}" tabindex="${activeSettingsTab === "appearance" ? "0" : "-1"}">🎨 Appearance</button>
          <button id="settingsTabRoleplay" type="button" role="tab" data-settings-tab="roleplay" aria-controls="settingsTabContent" aria-selected="${activeSettingsTab === "roleplay"}" tabindex="${activeSettingsTab === "roleplay" ? "0" : "-1"}">✍️ Roleplay</button>
        </nav>
        <main id="settingsTabContent" class="settings-tab-content" role="tabpanel" aria-labelledby="settingsTab${activeSettingsTab.charAt(0).toUpperCase()}${activeSettingsTab.slice(1)}"></main>
      </div>
    </div>
  `;

  const settingsTabs = [...vp.querySelectorAll("[data-settings-tab]")];
  settingsTabs.forEach((button, index) => {
    button.addEventListener("click", () => {
      activeSettingsTab = button.getAttribute("data-settings-tab");
      renderAll();
      document.querySelector(`[data-settings-tab="${activeSettingsTab}"]`)?.focus();
    });
    button.addEventListener("keydown", (event) => {
      let nextIndex;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = (index + 1) % settingsTabs.length;
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") nextIndex = (index - 1 + settingsTabs.length) % settingsTabs.length;
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = settingsTabs.length - 1;
      else return;
      event.preventDefault();
      activeSettingsTab = settingsTabs[nextIndex].getAttribute("data-settings-tab");
      renderAll();
      document.querySelector(`[data-settings-tab="${activeSettingsTab}"]`)?.focus();
    });
  });

  const content = vp.querySelector("#settingsTabContent");
  if (activeSettingsTab === "providers") {
    renderProviderSettingsView(content);
  } else if (activeSettingsTab === "appearance") {
    renderAppearanceSettingsView(content);
  } else {
    renderRoleplaySettingsView(content);
  }
}

function renderAppearanceSettingsView(vp) {
  if (!appearanceModule) {
    vp.innerHTML = `<div class="panel-card">Appearance controls are loading. Please try again.</div>`;
    return;
  }
  appearancePreferences = appearancePreferences || appearanceModule.loadAppearancePreferences();
  const prefs = appearancePreferences;
  const colorRows = APPEARANCE_COLOR_FIELDS.map(({ key, label, pair }) => `
    <div class="appearance-color-row">
      <span class="appearance-color-label">
        <strong>${label}</strong>
        <small>Used for ${pair}</small>
      </span>
      <input type="color" value="${prefs.colors[key]}" data-appearance-color="${key}" aria-label="${label} color" />
      <input type="text" id="appearance-${key}-hex" value="${prefs.colors[key]}" data-appearance-hex="${key}" pattern="^#[0-9A-Fa-f]{6}$" maxlength="7" aria-label="${label} hex value" aria-describedby="appearance-${key}-error" />
      <button type="button" class="appearance-reset-color" data-reset-color="${key}" aria-label="Reset ${label} to preset color">Reset</button>
      <span id="appearance-${key}-error" class="appearance-color-error" data-color-error="${key}" hidden>Use #RRGGBB</span>
    </div>
  `).join("");

  vp.innerHTML = `
    <div class="appearance-settings">
      <div class="settings-subheading">
        <div><h2>Appearance</h2><p>Preview and tune the colors and reading scale used by WorldForge.</p></div>
        <button type="button" id="btnResetAppearance">Reset to WorldForge Emerald</button>
      </div>

      <section class="panel-card appearance-presets-card" aria-labelledby="appearancePresetHeading">
        <div class="panel-title"><span id="appearancePresetHeading">Theme preset</span></div>
        <div class="appearance-preset-row">
          <label class="field-label" for="appearancePreset">Choose a starting palette</label>
          <select id="appearancePreset">
            <option value="emerald" ${prefs.theme === "emerald" ? "selected" : ""}>WorldForge Emerald</option>
            <option value="graphite" ${prefs.theme === "graphite" ? "selected" : ""}>Graphite</option>
            <option value="high-contrast" ${prefs.theme === "high-contrast" ? "selected" : ""}>High Contrast</option>
            <option value="custom" ${prefs.theme === "custom" ? "selected" : ""}>Custom</option>
          </select>
          <span id="appearanceSaveState" class="small-muted" role="status" aria-live="polite">${appearancePreferencesPersisted === false ? "Applied for this session; browser storage is unavailable" : appearancePreferencesPersisted === true ? "Saved in this browser" : "Changes save in this browser"}</span>
        </div>
      </section>

      <div class="appearance-editor-grid">
        <section class="panel-card appearance-colors-card" aria-labelledby="appearanceColorsHeading">
          <div class="panel-title"><span id="appearanceColorsHeading">Color roles</span></div>
          <p class="small-muted">Edit a swatch or enter a six-digit hex color. Semantic success, warning, and error colors remain distinct.</p>
          <div class="appearance-color-list">${colorRows}</div>
        </section>

        <div class="appearance-side-column">
          <section class="panel-card appearance-scale-card" aria-labelledby="appearanceScaleHeading">
            <div class="panel-title"><span id="appearanceScaleHeading">Text and dialogue</span></div>
            <label class="appearance-range-row" for="appearanceFontScale">
              <span>Interface scale</span><output id="appearanceFontScaleValue">${prefs.fontScale}%</output>
              <input id="appearanceFontScale" type="range" min="90" max="125" step="5" value="${prefs.fontScale}" />
            </label>
            <label class="appearance-range-row" for="appearanceVnFontSize">
              <span>Roleplay dialogue size</span><output id="appearanceVnFontSizeValue">${prefs.vnFontSize}px</output>
              <input id="appearanceVnFontSize" type="range" min="13" max="22" step="0.5" value="${prefs.vnFontSize}" />
            </label>
            <label class="appearance-range-row" for="appearanceVnOpacity">
              <span>Dialogue box opacity</span><output id="appearanceVnOpacityValue">${Math.round(prefs.vnBoxOpacity * 100)}%</output>
              <input id="appearanceVnOpacity" type="range" min="0.4" max="0.98" step="0.02" value="${prefs.vnBoxOpacity}" />
            </label>
          </section>

          <section class="panel-card appearance-preview-card" aria-labelledby="appearancePreviewHeading">
            <div class="panel-title"><span id="appearancePreviewHeading">Live preview</span></div>
            <div class="appearance-preview">
              <div class="appearance-preview-panel">
                <strong>WorldForge preview</strong>
                <p>Primary text, <span class="preview-secondary">supporting text</span>, and <span class="preview-emphasis">emphasis</span>.</p>
                <button type="button" class="btn-emerald">Primary action</button>
                <div class="appearance-preview-states" aria-label="Control states">
                  <button type="button" class="preview-state-selected">Selected</button>
                  <button type="button" class="preview-state-hover">Hover</button>
                  <button type="button" class="preview-state-focus" aria-label="Keyboard focus state example">Focus</button>
                  <button type="button" disabled>Disabled</button>
                </div>
              </div>
              <div class="appearance-preview-dialog-backdrop">
                <div class="appearance-preview-dialog">
                  <strong>Dialog surface</strong>
                  <p>Modal surface over the selected dimmed backdrop.</p>
                </div>
              </div>
              <div class="appearance-preview-vn">
                <strong class="preview-speaker">Daphne Greengrass</strong>
                <p>“A preview of roleplay dialogue, so you can check readability before returning to the story.”</p>
              </div>
            </div>
          </section>

          <section class="panel-card appearance-contrast-card" aria-labelledby="appearanceContrastHeading">
            <div class="panel-title"><span id="appearanceContrastHeading">Contrast check</span></div>
            <p class="small-muted">Checks the main text, input, dialogue, accent, and focus pairs shown here; this guide is not a full accessibility audit.</p>
            <ul id="appearanceContrastResults" class="appearance-contrast-list" aria-live="polite"></ul>
          </section>
        </div>
      </div>
    </div>
  `;

  const saveAndPreview = () => {
    const colors = { ...appearancePreferences.colors };
    vp.querySelectorAll("[data-appearance-hex]").forEach((input) => {
      const key = input.getAttribute("data-appearance-hex");
      if (/^#[0-9a-f]{6}$/i.test(input.value)) {
        colors[key] = input.value.toLowerCase();
        input.setAttribute("aria-invalid", "false");
        const error = vp.querySelector(`[data-color-error="${key}"]`);
        if (error) error.hidden = true;
      } else {
        input.setAttribute("aria-invalid", "true");
        const error = vp.querySelector(`[data-color-error="${key}"]`);
        if (error) error.hidden = false;
      }
    });
    vp.querySelectorAll("[data-appearance-color]").forEach((input) => {
      colors[input.getAttribute("data-appearance-color")] = input.value.toLowerCase();
    });
    const validHex = [...vp.querySelectorAll("[data-appearance-hex]")].every((input) => /^#[0-9a-f]{6}$/i.test(input.value));
    if (!validHex) return;

    appearancePreferences = appearanceModule.normalizeAppearancePreferences({
      ...appearancePreferences,
      theme: "custom",
      colors,
      fontScale: Number(document.getElementById("appearanceFontScale").value),
      vnFontSize: Number(document.getElementById("appearanceVnFontSize").value),
      vnBoxOpacity: Number(document.getElementById("appearanceVnOpacity").value),
    });
    const persisted = saveAppearanceAndApply(appearancePreferences);
    const preset = document.getElementById("appearancePreset");
    if (preset) preset.value = "custom";
    document.getElementById("appearanceSaveState").textContent = persisted
      ? "Saved in this browser"
      : "Applied for this session; browser storage is unavailable";
    document.getElementById("appearanceFontScaleValue").textContent = `${appearancePreferences.fontScale}%`;
    document.getElementById("appearanceVnFontSizeValue").textContent = `${appearancePreferences.vnFontSize}px`;
    document.getElementById("appearanceVnOpacityValue").textContent = `${Math.round(appearancePreferences.vnBoxOpacity * 100)}%`;
    updateAppearanceContrast(vp, appearancePreferences);
  };

  vp.querySelectorAll("[data-appearance-color]").forEach((input) => {
    input.addEventListener("input", () => {
      const hexInput = vp.querySelector(`[data-appearance-hex="${input.getAttribute("data-appearance-color")}"]`);
      if (hexInput) hexInput.value = input.value;
      saveAndPreview();
    });
  });
  vp.querySelectorAll("[data-appearance-hex]").forEach((input) => {
    input.addEventListener("input", () => {
      if (!/^#[0-9a-f]{6}$/i.test(input.value)) {
        input.setAttribute("aria-invalid", "true");
        const error = vp.querySelector(`[data-color-error="${input.getAttribute("data-appearance-hex")}"]`);
        if (error) error.hidden = false;
        return;
      }
      input.setAttribute("aria-invalid", "false");
      const error = vp.querySelector(`[data-color-error="${input.getAttribute("data-appearance-hex")}"]`);
      if (error) error.hidden = true;
      const colorInput = vp.querySelector(`[data-appearance-color="${input.getAttribute("data-appearance-hex")}"]`);
      if (colorInput) colorInput.value = input.value;
      saveAndPreview();
    });
  });

  vp.querySelectorAll("[data-reset-color]").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.getAttribute("data-reset-color");
      const next = appearanceModule.resetAppearanceColor(appearancePreferences, key);
      const color = next.colors[key];
      const persisted = saveAppearanceAndApply(next);
      const picker = vp.querySelector(`[data-appearance-color="${key}"]`);
      const hex = vp.querySelector(`[data-appearance-hex="${key}"]`);
      if (picker) picker.value = color;
      if (hex) hex.value = color;
      const preset = document.getElementById("appearancePreset");
      if (preset) preset.value = "custom";
      document.getElementById("appearanceSaveState").textContent = persisted
        ? "Saved in this browser"
        : "Applied for this session; browser storage is unavailable";
      updateAppearanceContrast(vp, appearancePreferences);
    });
  });

  ["appearanceFontScale", "appearanceVnFontSize", "appearanceVnOpacity"].forEach((id) => {
    document.getElementById(id).addEventListener("input", saveAndPreview);
  });

  document.getElementById("appearancePreset").addEventListener("change", (event) => {
    if (event.target.value === "custom") return;
    appearancePreferences = appearanceModule.applyAppearancePreset(event.target.value, appearancePreferences);
    const persisted = saveAppearanceAndApply(appearancePreferences);
    renderSettingsView(document.getElementById("mainViewport"));
    if (!persisted) setStatus("Palette applied for this session, but browser storage is unavailable");
  });

  document.getElementById("btnResetAppearance").addEventListener("click", () => {
    appearancePreferences = appearanceModule.getAppearancePreset("emerald");
    const persisted = saveAppearanceAndApply(appearancePreferences);
    renderSettingsView(document.getElementById("mainViewport"));
    setStatus(persisted ? "Appearance reset to WorldForge Emerald" : "Appearance reset for this session; browser storage is unavailable");
  });

  updateAppearanceContrast(vp, prefs);
}

function updateAppearanceContrast(root, preferences) {
  if (!appearanceModule) return;
  const checks = [
    { label: "Primary text / app background", foregroundKey: "textPrimary", backgroundKey: "canvas", minimum: 4.5 },
    { label: "Primary text / panel", foregroundKey: "textPrimary", backgroundKey: "panel", minimum: 4.5 },
    { label: "Primary text / elevated surface", foregroundKey: "textPrimary", backgroundKey: "elevated", minimum: 4.5 },
    { label: "Primary text / dialog surface", foregroundKey: "textPrimary", backgroundKey: "dialog", minimum: 4.5 },
    { label: "Primary text / input surface", foregroundKey: "textPrimary", backgroundKey: "input", minimum: 4.5 },
    { label: "Secondary text / panel", foregroundKey: "textSecondary", backgroundKey: "panel", minimum: 4.5 },
    { label: "Muted text / panel", foregroundKey: "textMuted", backgroundKey: "panel", minimum: 4.5 },
    { label: "Metadata text / panel", foregroundKey: "textDim", backgroundKey: "panel", minimum: 4.5 },
    { label: "Accent links / app background", foregroundKey: "accent", backgroundKey: "canvas", minimum: 4.5 },
    { label: "Accent hover / app background", foregroundKey: "accentHover", backgroundKey: "canvas", minimum: 4.5 },
    { label: "Button label / emphasis", foregroundKey: null, backgroundKey: "accent", minimum: 4.5 },
    { label: "Input border / input surface", foregroundKey: "inputBorder", backgroundKey: "input", minimum: 3 },
    { label: "Keyboard focus / app background", foregroundKey: "focusRing", backgroundKey: "canvas", minimum: 3 },
    { label: "Roleplay dialogue / dialogue surface", foregroundKey: "dialogueText", backgroundKey: "dialogueSurface", minimum: 4.5 },
    { label: "Speaker text / dialogue surface", foregroundKey: "speakerText", backgroundKey: "dialogueSurface", minimum: 4.5 },
  ];
  const list = root.querySelector("#appearanceContrastResults");
  if (!list) return;
  list.innerHTML = checks.map((check) => {
    const background = preferences.colors[check.backgroundKey];
    const foreground = check.foregroundKey
      ? preferences.colors[check.foregroundKey]
      : appearanceModule.accessibleTextColor(background);
    const ratio = appearanceModule.contrastRatio(foreground, background);
    const passes = ratio >= check.minimum;
    const restoreButton = !passes && check.foregroundKey
      ? `<button type="button" data-restore-contrast="${check.foregroundKey}" data-contrast-background="${check.backgroundKey}" aria-label="Restore accessible ${check.label.toLowerCase()} color">Restore accessible color</button>`
      : "";
    return `<li class="${passes ? "contrast-pass" : "contrast-warning"}"><span>${passes ? "✓ Pass" : "⚠ Warning"} · ${check.label}</span><strong>${ratio}:1${passes ? "" : ` — below ${check.minimum}:1`}</strong>${restoreButton}</li>`;
  }).join("");

  list.querySelectorAll("[data-restore-contrast]").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.getAttribute("data-restore-contrast");
      const background = preferences.colors[button.getAttribute("data-contrast-background")];
      const replacement = appearanceModule.accessibleTextColor(background);
      const next = appearanceModule.normalizeAppearancePreferences({
        ...preferences,
        theme: "custom",
        colors: { ...preferences.colors, [key]: replacement },
      });
      const persisted = saveAppearanceAndApply(next);
      const colorPicker = root.querySelector(`[data-appearance-color="${key}"]`);
      const hexInput = root.querySelector(`[data-appearance-hex="${key}"]`);
      if (colorPicker) colorPicker.value = replacement;
      if (hexInput) hexInput.value = replacement;
      const preset = root.querySelector("#appearancePreset");
      if (preset) preset.value = "custom";
      const savedState = root.querySelector("#appearanceSaveState");
      if (savedState) savedState.textContent = persisted
        ? "Saved in this browser"
        : "Applied for this session; browser storage is unavailable";
      updateAppearanceContrast(root, appearancePreferences);
    });
  });
}

function renderRoleplaySettingsView(vp) {
  vp.innerHTML = `
    <div class="roleplay-settings">
      <div class="settings-subheading"><div><h2>Active roleplay</h2><p>These controls affect the selected world/session, not global appearance.</p></div></div>
      <section class="panel-card">
        <div class="panel-title">
          <span>✍️ Author’s Note / Director Steering (Slot [7])</span>
          <button id="btnSaveAuthorsNoteSettings" class="btn-emerald">Save Author’s Note</button>
        </div>
        <label for="settingsAuthorsNote" class="field-label">Author’s Note text for the active roleplay</label>
        <textarea id="settingsAuthorsNote" rows="5" style="width:100%;">${appState.authorsNote || ""}</textarea>
      </section>
    </div>
  `;
  document.getElementById("btnSaveAuthorsNoteSettings").addEventListener("click", async () => {
    appState = await api("/api/world/update", "POST", {
      authorsNote: document.getElementById("settingsAuthorsNote").value,
    });
    setStatus("Updated active roleplay Author’s Note");
    renderAll();
  });
}

function renderConnectionsView(vp) {
  activeSettingsTab = "providers";
  currentView = "settings";
  renderSettingsView(vp);
}

// ============================================================================
// Initialization & Top Navbar Bindings
// ============================================================================
window.addEventListener("DOMContentLoaded", async () => {
  try {
    appearanceModule = await import("/appearance-preferences.js");
    let appearanceStorage = null;
    try {
      appearanceStorage = window.localStorage;
    } catch {
      appearanceStorage = null;
    }
    const storageState = appearanceModule.inspectAppearanceStorage(appearanceStorage);
    appearancePreferencesPersisted = !storageState.available ? false : storageState.hasSavedPreferences ? true : null;
    appearancePreferences = appearanceModule.loadAppearancePreferences(appearanceStorage);
    appearanceModule.applyAppearancePreferences(document.documentElement, appearancePreferences);
  } catch (error) {
    console.warn("Appearance preferences could not be loaded; using the default theme.", error);
  }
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

  // Bind Off-Screen World Hub Modal
  document.getElementById("btnCloseOffscreenModal").addEventListener("click", closeOffscreenWorldModal);
  document.getElementById("offscreenWorldModal").addEventListener("click", (e) => {
    if (e.target.id === "offscreenWorldModal") closeOffscreenWorldModal();
  });
  document.getElementById("btnMarkAllOffscreenRead").addEventListener("click", () => {
    for (const ev of getOffscreenEventsList()) {
      seenOffscreenEventIds.add(ev.id);
    }
    setStatus("✓ Marked all off-screen locations as read");
    renderOffscreenWorldModalContent();
    renderAll();
  });

  // Bind Universal Delete Confirmation Modal
  document.getElementById("btnCancelConfirmDelete").addEventListener("click", closeConfirmDeleteModal);
  document.getElementById("confirmDeleteModal").addEventListener("click", (e) => {
    if (e.target.id === "confirmDeleteModal") closeConfirmDeleteModal();
  });
  document.getElementById("btnExecuteConfirmDelete").addEventListener("click", async () => {
    const fn = pendingConfirmDeleteCallback;
    closeConfirmDeleteModal();
    if (typeof fn === "function") {
      await fn();
    }
  });

  // Bind Live System & Agent Telemetry Logs Modal
  const navLogsBtn = document.getElementById("navBtnSystemLogs");
  if (navLogsBtn) {
    navLogsBtn.addEventListener("click", openSystemLogsModal);
  }
  document.getElementById("btnCloseSystemLogsModal").addEventListener("click", closeSystemLogsModal);
  document.getElementById("systemLogsModal").addEventListener("click", (e) => {
    if (e.target.id === "systemLogsModal") closeSystemLogsModal();
  });
  document.getElementById("btnRefreshSystemLogs").addEventListener("click", refreshSystemLogsModalContent);
  document.getElementById("btnClearSystemLogs").addEventListener("click", async () => {
    const resp = await api("/api/logs/clear", "POST");
    cachedSystemLogs = resp.logs || [];
    renderSystemLogsModalContent();
  });
  document.getElementById("btnCopySystemLogs").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(cachedSystemLogs, null, 2));
      setStatus("📋 Copied all system logs to clipboard!");
    } catch {}
  });
  document.getElementById("systemLogsSearchInput").addEventListener("input", (e) => {
    systemLogsFilterQuery = e.target.value;
    renderSystemLogsModalContent();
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

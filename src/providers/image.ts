export type ImageProviderType = "fal" | "comfyui" | "graydient";

export interface Txt2ImgRequest {
  positivePrompt: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  seed?: number;
}

export interface FalConfig {
  provider: "fal";
  apiKey: string;
  endpoint: string; // e.g. "fal-ai/flux-pro/v1.1-ultra" or "fal-ai/flux/dev"
}

export interface ComfyUIConfig {
  provider: "comfyui";
  baseUrl: string; // e.g. "http://127.0.0.1:8188"
  workflowApiJson: Record<string, unknown>;
}

export interface GraydientConfig {
  provider: "graydient";
  apiKey: string;
  workflowSlug: string; // discovered from GET /api/v3/workflows (supports_txt2img: true)
}

export type ImageProviderConfig = FalConfig | ComfyUIConfig | GraydientConfig;

/**
 * Unified Image Generation Dispatcher supporting:
 * 1. fal.ai (REST / Queue API)
 * 2. Local ComfyUI (Workflow template injection + /prompt + /history polling)
 * 3. Graydient AI (v3 SSE stream + GET /api/v3/render/{hash} poll hybrid)
 */
export async function generateSceneImage(
  config: ImageProviderConfig,
  req: Txt2ImgRequest
): Promise<{ imageUrl: string; provider: ImageProviderType }> {
  switch (config.provider) {
    case "fal":
      return generateViaFal(config, req);
    case "comfyui":
      return generateViaComfyUI(config, req);
    case "graydient":
      return generateViaGraydient(config, req);
  }
}

async function generateViaFal(
  config: FalConfig,
  req: Txt2ImgRequest
): Promise<{ imageUrl: string; provider: "fal" }> {
  const res = await fetch(`https://fal.run/${config.endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Key ${config.apiKey}`,
    },
    body: JSON.stringify({
      prompt: req.positivePrompt,
      image_size: {
        width: req.width ?? 1280,
        height: req.height ?? 720,
      },
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
    }),
  });

  if (!res.ok) {
    throw new Error(`[fal.ai] HTTP ${res.status}: ${await res.text()}`);
  }

  const data = (await res.json()) as { images?: Array<{ url: string }> };
  const imageUrl = data.images?.[0]?.url;
  if (!imageUrl) throw new Error("[fal.ai] No image URL returned");
  return { imageUrl, provider: "fal" };
}

async function generateViaComfyUI(
  config: ComfyUIConfig,
  req: Txt2ImgRequest
): Promise<{ imageUrl: string; provider: "comfyui" }> {
  const workflowStr = JSON.stringify(config.workflowApiJson)
    .replaceAll("{{positive_prompt}}", JSON.stringify(req.positivePrompt).slice(1, -1))
    .replaceAll("{{negative_prompt}}", JSON.stringify(req.negativePrompt ?? "").slice(1, -1))
    .replaceAll('"{{width}}"', String(req.width ?? 1280))
    .replaceAll('"{{height}}"', String(req.height ?? 720))
    .replaceAll('"{{seed}}"', String(req.seed ?? Math.floor(Math.random() * 1e9)));

  const promptRes = await fetch(`${config.baseUrl}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: JSON.parse(workflowStr) }),
  });

  if (!promptRes.ok) {
    throw new Error(`[ComfyUI] HTTP ${promptRes.status}: ${await promptRes.text()}`);
  }

  const { prompt_id } = (await promptRes.json()) as { prompt_id: string };

  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const histRes = await fetch(`${config.baseUrl}/history/${prompt_id}`);
    if (!histRes.ok) continue;
    const hist = (await histRes.json()) as Record<
      string,
      { outputs?: Record<string, { images?: Array<{ filename: string; subfolder: string; type: string }> }> }
    >;
    const entry = hist[prompt_id];
    if (!entry?.outputs) continue;
    for (const nodeOut of Object.values(entry.outputs)) {
      const img = nodeOut.images?.[0];
      if (img) {
        const params = new URLSearchParams({
          filename: img.filename,
          subfolder: img.subfolder ?? "",
          type: img.type ?? "output",
        });
        return {
          imageUrl: `${config.baseUrl}/view?${params.toString()}`,
          provider: "comfyui",
        };
      }
    }
  }

  throw new Error("[ComfyUI] Timed out waiting for workflow execution");
}

export interface GraydientWorkflowInfo {
  slug: string;
  name: string;
  description: string;
  supports_txt2img: boolean;
  default_width?: number;
  default_height?: number;
}

export const CURATED_GRAYDIENT_WORKFLOWS: GraydientWorkflowInfo[] = [
  {
    slug: "flux-dev",
    name: "Flux.1 Dev (High-Fidelity Photoreal & Cinematic)",
    description: "State-of-the-art 12B rectified flow transformer for complex multi-character scenes and exact garment fidelity.",
    supports_txt2img: true,
    default_width: 1280,
    default_height: 720,
  },
  {
    slug: "flux-pro",
    name: "Flux.1 Pro Ultra (16:9 Widescreen Cinema)",
    description: "Maximum prompt adherence for multi-character spatial composition and faceclaim likeness.",
    supports_txt2img: true,
    default_width: 1344,
    default_height: 768,
  },
  {
    slug: "juggernaut-xl",
    name: "Juggernaut XL v11 (Photorealistic Portrait & Scene)",
    description: "SDXL photorealistic model tuned for dramatic lighting, skin texture, and period/modern attire.",
    supports_txt2img: true,
    default_width: 1216,
    default_height: 832,
  },
  {
    slug: "realvis-xl",
    name: "RealVisXL v5.0 (Natural Cinematic Lighting)",
    description: "Photorealistic SDXL workflow ideal for grounded life-simulation and realistic facial features.",
    supports_txt2img: true,
    default_width: 1216,
    default_height: 832,
  },
  {
    slug: "pony-realism",
    name: "Pony Realism v2.2 (Uncensored Character & Scene)",
    description: "High character expression and pose adherence across stylized and realistic roleplay scenes.",
    supports_txt2img: true,
    default_width: 1216,
    default_height: 832,
  },
  {
    slug: "illustrious-xl",
    name: "Illustrious XL (Visual Novel & Anime Cinema)",
    description: "High-detail visual novel illustration workflow with crisp lighting and background art.",
    supports_txt2img: true,
    default_width: 1280,
    default_height: 720,
  },
];

/**
 * Fetches live txt2img-capable workflows from Graydient AI v3 JSON:API (`GET https://my.graydient.ai/api/v3/workflows/?per_page=1000`),
 * reading `w.attributes.supports_txt2img`, `w.attributes.slug`, and `w.attributes.name`.
 */
export async function fetchGraydientWorkflows(
  apiKey?: string,
  timeoutMs = 8_000
): Promise<{ workflows: GraydientWorkflowInfo[]; source: "live_api" | "curated_catalog"; error?: string }> {
  if (!apiKey || !apiKey.trim()) {
    return { workflows: CURATED_GRAYDIENT_WORKFLOWS, source: "curated_catalog" };
  }
  const endpoints = [
    "https://my.graydient.ai/api/v3/workflows/?per_page=1000",
    "https://app.graydient.ai/api/v3/workflows/?per_page=1000",
  ];
  const boundedTimeoutMs = Number.isFinite(timeoutMs) ? Math.min(30_000, Math.max(1, timeoutMs)) : 8_000;
  const timeoutSignal = AbortSignal.timeout(boundedTimeoutMs);
  let lastError = "";
  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "application/vnd.api+json",
          Authorization: `Bearer ${apiKey.trim()}`,
        },
        signal: timeoutSignal,
      });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      const json = (await res.json()) as {
        data?: Array<{
          attributes?: Record<string, unknown>;
          slug?: string;
          name?: string;
          description?: string;
          supports_txt2img?: boolean;
        }>;
      };
      const rawList = Array.isArray(json?.data) ? json.data : [];
      const parsed: GraydientWorkflowInfo[] = rawList
        .map((w) => {
          const attr = (w?.attributes ?? w ?? {}) as Record<string, unknown>;
          return {
            slug: String(attr.slug || ""),
            name: String(attr.name || attr.slug || ""),
            description: String(attr.description || "Graydient v3 txt2img workflow"),
            supports_txt2img: Boolean(attr.supports_txt2img),
          };
        })
        .filter((w) => w.slug && w.supports_txt2img);

      if (parsed.length > 0) {
        return { workflows: parsed, source: "live_api" };
      }
    } catch (e) {
      lastError = (e as Error).message;
    }
    if (timeoutSignal.aborted) break;
  }
  return {
    workflows: CURATED_GRAYDIENT_WORKFLOWS,
    source: "curated_catalog",
    error: lastError || undefined,
  };
}

function findNestedImages(obj: unknown): Array<{ url: string }> | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  if (Array.isArray(rec.images) && rec.images.length > 0) {
    return rec.images as Array<{ url: string }>;
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === "object") {
      const found = findNestedImages(val);
      if (found) return found;
    }
  }
  return null;
}

function findNestedError(obj: unknown): unknown {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  if (rec.error_details || rec.error) return rec.error_details || rec.error;
  for (const val of Object.values(rec)) {
    if (val && typeof val === "object") {
      const found = findNestedError(val);
      if (found) return found;
    }
  }
  return null;
}

function findNestedRenderHash(obj: unknown): string | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.render_hash === "string" && rec.render_hash) {
    return rec.render_hash;
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === "object") {
      const found = findNestedRenderHash(val);
      if (found) return found;
    }
  }
  return null;
}

export type ImageLogHook = (entry: {
  level: "info" | "warn" | "error";
  category: string;
  message: string;
  details?: Record<string, unknown>;
}) => void;

let globalImageLogger: ImageLogHook | null = null;

export function setGlobalImageLogger(fn: ImageLogHook): void {
  globalImageLogger = fn;
}

async function generateViaGraydient(
  config: GraydientConfig,
  req: Txt2ImgRequest
): Promise<{ imageUrl: string; provider: "graydient" }> {
  const baseUrl = "https://my.graydient.ai/api/v3";
  const key = config.apiKey.trim();
  const slug = (config.workflowSlug || "").replace(/^\/+/, "").trim();
  const width = Math.min(1440, Math.max(256, Number(req.width) || 1280));
  const height = Math.min(1440, Math.max(256, Number(req.height) || 720));
  const startedAt = Date.now();

  // Graydient v3 expresses workflow, negative prompt, seed, and size directly inside the prompt string:
  let grayPrompt: string;
  if (req.positivePrompt.trim().startsWith("/")) {
    grayPrompt = req.positivePrompt.trim();
  } else if (slug) {
    grayPrompt = `/workflow /run:${slug} ${req.positivePrompt.trim()}`;
  } else {
    grayPrompt = `/render ${req.positivePrompt.trim()}`;
  }
  if (req.negativePrompt && req.negativePrompt.trim()) {
    grayPrompt += ` [${req.negativePrompt.trim()}]`;
  }
  if (typeof req.seed === "number" && Number.isFinite(req.seed) && req.seed >= 0) {
    grayPrompt += ` /seed:${req.seed}`;
  }
  if (!/\/size:\d+x\d+/i.test(grayPrompt)) {
    grayPrompt += ` /size:${width}x${height}`;
  }

  globalImageLogger?.({
    level: "info",
    category: "IMAGE-GRAYDIENT",
    message: `Submitting 1:1 scene render to Graydient v3 (workflow: /${slug || "render"}, size: ${width}x${height})`,
    details: {
      workflowSlug: slug,
      width,
      height,
      grayPrompt,
    },
  });

  const submitResult = await fetch(`${baseUrl}/render/`, {
    method: "POST",
    headers: {
      "Content-Type": "application/vnd.api+json",
      Accept: "application/vnd.api+json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      prompt: grayPrompt,
      stream: true,
      session_id: `wf-${Date.now()}`,
    }),
  });

  if (!submitResult.ok) {
    const errText = await submitResult.text();
    globalImageLogger?.({
      level: "error",
      category: "IMAGE-ERROR",
      message: `Graydient HTTP ${submitResult.status}: ${errText.slice(0, 300)}`,
      details: { status: submitResult.status, error: errText },
    });
    throw new Error(`[Graydient] HTTP ${submitResult.status}: ${errText}`);
  }

  // Hybrid SSE stream + GET /api/v3/render/{hash} poller (exact proven architecture)
  const imageUrl = await new Promise<string>((resolveOriginal, rejectOriginal) => {
    let settled = false;
    let pollInterval: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (pollInterval) clearInterval(pollInterval);
      clearTimeout(timeout);
      try {
        (submitResult.body as unknown as { destroy?: () => void })?.destroy?.();
      } catch {
        // ignore
      }
    };

    const settleResolve = (url: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      globalImageLogger?.({
        level: "info",
        category: "IMAGE-DONE",
        message: `✓ Graydient render completed in ${Date.now() - startedAt}ms → ${url}`,
        details: { imageUrl: url, elapsedMs: Date.now() - startedAt },
      });
      resolveOriginal(url);
    };

    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      globalImageLogger?.({
        level: "error",
        category: "IMAGE-ERROR",
        message: `✗ Graydient render failed after ${Date.now() - startedAt}ms: ${err.message}`,
        details: { error: err.message, elapsedMs: Date.now() - startedAt },
      });
      rejectOriginal(err);
    };

    const timeout = setTimeout(() => {
      settleReject(new Error("[Graydient] Render timed out after 180s"));
    }, 180000);

    const startPolling = (renderHash: string) => {
      if (pollInterval) return;
      pollInterval = setInterval(async () => {
        try {
          const statusRes = await fetch(`${baseUrl}/render/${renderHash}`, {
            headers: {
              Accept: "application/vnd.api+json",
              Authorization: `Bearer ${key}`,
            },
          });
          if (!statusRes.ok) return;
          const statusData = (await statusRes.json()) as {
            data?: { attributes?: { images?: Array<{ url: string }> } };
            images?: Array<{ url: string }>;
          };
          const attributes = statusData?.data?.attributes ?? statusData ?? {};
          const images = Array.isArray(attributes.images) ? attributes.images : [];
          if (images.length > 0 && images[0]?.url) {
            settleResolve(images[0].url);
          }
        } catch {
          // transient poll errors are ignored until timeout
        }
      }, 4000);
    };

    const handleEvent = (msg: unknown) => {
      const images = findNestedImages(msg);
      if (images && images[0]?.url) {
        settleResolve(images[0].url);
        return;
      }
      const err = findNestedError(msg);
      if (err) {
        settleReject(new Error(typeof err === "string" ? err : JSON.stringify(err)));
        return;
      }
      const hash = findNestedRenderHash(msg);
      if (hash) {
        startPolling(hash);
      }
    };

    (async () => {
      if (!submitResult.body) return;
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of submitResult.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            handleEvent(JSON.parse(payload));
          } catch {
            // ignore partial JSON
          }
        }
      }
    })().catch((e) => {
      if (!pollInterval) settleReject(e instanceof Error ? e : new Error(String(e)));
    });
  });

  return { imageUrl, provider: "graydient" };
}

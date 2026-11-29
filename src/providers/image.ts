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
 * Fetches live txt2img-capable workflows from Graydient AI v3 API (`GET /api/v3/workflows/`),
 * filtering to `supports_txt2img !== false`, and merges with curated defaults if offline/no key.
 */
export async function fetchGraydientWorkflows(
  apiKey?: string
): Promise<{ workflows: GraydientWorkflowInfo[]; source: "live_api" | "curated_catalog" }> {
  if (!apiKey || !apiKey.trim()) {
    return { workflows: CURATED_GRAYDIENT_WORKFLOWS, source: "curated_catalog" };
  }
  const endpoints = [
    "https://app.graydient.ai/api/v3/workflows/",
    "https://api.graydient.ai/api/v3/workflows/",
  ];
  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey.trim()}`,
        },
      });
      if (!res.ok) continue;
      const json = (await res.json()) as {
        data?: Array<Record<string, unknown>>;
        results?: Array<Record<string, unknown>>;
      } | Array<Record<string, unknown>>;
      const rawList = Array.isArray(json)
        ? json
        : Array.isArray(json.data)
          ? json.data
          : Array.isArray(json.results)
            ? json.results
            : [];
      const parsed: GraydientWorkflowInfo[] = rawList
        .filter((w) => w && w.supports_txt2img !== false && (w.slug || w.name))
        .map((w) => ({
          slug: String(w.slug || w.name),
          name: String(w.name || w.slug),
          description: String(w.description || "Graydient v3 txt2img workflow"),
          supports_txt2img: true,
        }));
      if (parsed.length > 0) {
        return { workflows: parsed, source: "live_api" };
      }
    } catch {
      // try next endpoint
    }
  }
  return { workflows: CURATED_GRAYDIENT_WORKFLOWS, source: "curated_catalog" };
}

async function generateViaGraydient(
  config: GraydientConfig,
  req: Txt2ImgRequest
): Promise<{ imageUrl: string; provider: "graydient" }> {
  const baseUrl = "https://app.graydient.ai/api/v3";
  const headers = {
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json",
    Authorization: `Bearer ${config.apiKey}`,
  };

  const slug = (config.workflowSlug || "flux-dev").replace(/^\/+/, "");
  const fullPrompt = req.negativePrompt
    ? `/${slug} ${req.positivePrompt} [negative: ${req.negativePrompt}]`
    : `/${slug} ${req.positivePrompt}`;

  const res = await fetch(`${baseUrl}/render/`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      prompt: fullPrompt,
      workflow: slug,
      stream: true,
    }),
  });

  if (!res.ok) {
    throw new Error(`[Graydient] HTTP ${res.status}: ${await res.text()}`);
  }

  const text = await res.text();
  let renderHash: string | undefined;

  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const payload = JSON.parse(line.slice(5).trim());
      if (payload.render_hash) renderHash = payload.render_hash;
      const mediaUrl = payload.images?.[0]?.url ?? payload.media?.[0]?.url ?? payload.url;
      if (mediaUrl) return { imageUrl: mediaUrl, provider: "graydient" };
    } catch {
      // ignore partial SSE lines
    }
  }

  if (!renderHash) {
    throw new Error("[Graydient] Stream ended without image URL or render_hash");
  }

  // Fallback poll GET /api/v3/render/{renderHash}
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const pollRes = await fetch(`${baseUrl}/render/${renderHash}`, { headers });
    if (!pollRes.ok) continue;
    const pollData = (await pollRes.json()) as {
      data?: { images?: Array<{ url: string }>; media?: Array<{ url: string }> };
    };
    const url = pollData.data?.images?.[0]?.url ?? pollData.data?.media?.[0]?.url;
    if (url) return { imageUrl: url, provider: "graydient" };
  }

  throw new Error(`[Graydient] Render ${renderHash} timed out`);
}

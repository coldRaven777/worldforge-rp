export type LLMProviderType = "openrouter" | "nanogpt";

export interface LLMProviderConfig {
  provider: LLMProviderType;
  apiKey: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  enablePromptCaching?: boolean;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  cacheControl?: boolean;
}

const PROVIDER_ENDPOINTS: Record<LLMProviderType, string> = {
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
  nanogpt: "https://nano-gpt.com/api/v1/chat/completions",
};

export type LlmLogHook = (entry: {
  level: "info" | "warn" | "error";
  category: string;
  message: string;
  details?: Record<string, unknown>;
}) => void;

let globalLlmLogger: LlmLogHook | null = null;

export function setGlobalLlmLogger(fn: LlmLogHook): void {
  globalLlmLogger = fn;
}

/**
 * Extracts and parses a JSON object from raw LLM output (handles ```json fences or leading/trailing text).
 */
export function parseJsonFromLlmOutput<T = Record<string, unknown>>(raw: string, fallback: T): T {
  if (!raw || !raw.trim()) return fallback;
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        // fall through
      }
    }
    return fallback;
  }
}

/**
 * Native LLM Client supporting OpenRouter and NanoGPT with KV-cache headers, automatic JSON-mode fallback, and full telemetry logging.
 */
export async function callLLM(params: {
  config: LLMProviderConfig;
  messages: ChatMessage[];
  jsonMode?: boolean;
  label?: string;
}): Promise<string> {
  const { config, messages, jsonMode, label = "LLM Call" } = params;
  const url = PROVIDER_ENDPOINTS[config.provider] || PROVIDER_ENDPOINTS.openrouter;
  const startedAt = Date.now();

  const formattedMessages = messages.map((m) => {
    if (config.enablePromptCaching && m.cacheControl && config.provider === "openrouter") {
      return {
        role: m.role,
        content: [
          {
            type: "text",
            text: m.content,
            cache_control: { type: "ephemeral" },
          },
        ],
      };
    }
    return { role: m.role, content: m.content };
  });

  const totalChars = messages.reduce((acc, m) => acc + (m.content?.length || 0), 0);

  globalLlmLogger?.({
    level: "info",
    category: "LLM-REQ",
    message: `[${label}] → ${config.provider.toUpperCase()} (${config.model}) · ${messages.length} msgs (~${Math.ceil(totalChars / 4)} tok)${jsonMode ? " [JSON]" : ""}`,
    details: {
      label,
      provider: config.provider,
      model: config.model,
      endpoint: url,
      messageCount: messages.length,
      estimatedTokens: Math.ceil(totalChars / 4),
      jsonMode: Boolean(jsonMode),
      lastUserMessagePreview: messages.at(-1)?.content?.slice(0, 280) || "",
    },
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${config.apiKey.trim()}`,
  };

  if (config.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://worldforge.local";
    headers["X-Title"] = "WorldForge RP";
  }

  const doRequest = async (includeResponseFormat: boolean) => {
    return fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: config.model,
        messages: formattedMessages,
        temperature: config.temperature ?? 0.75,
        max_tokens: config.maxTokens ?? 2048,
        ...(includeResponseFormat ? { response_format: { type: "json_object" } } : {}),
      }),
    });
  };

  let response = await doRequest(Boolean(jsonMode));

  // Many NanoGPT / OpenRouter models reject response_format: { type: "json_object" } with HTTP 400.
  if (!response.ok && jsonMode && response.status === 400) {
    globalLlmLogger?.({
      level: "warn",
      category: "LLM-RETRY",
      message: `[${label}] ${config.provider.toUpperCase()} (${config.model}) returned HTTP 400 with response_format=json_object; retrying with prompt-level JSON extraction...`,
    });
    response = await doRequest(false);
  }

  const elapsedMs = Date.now() - startedAt;

  if (!response.ok) {
    const errText = await response.text();
    globalLlmLogger?.({
      level: "error",
      category: "LLM-ERROR",
      message: `[${label}] ✗ ${config.provider.toUpperCase()} (${config.model}) HTTP ${response.status} after ${elapsedMs}ms: ${errText.slice(0, 300)}`,
      details: {
        label,
        provider: config.provider,
        model: config.model,
        status: response.status,
        elapsedMs,
        errorBody: errText.slice(0, 1000),
      },
    });
    throw new Error(`[${config.provider}] HTTP ${response.status}: ${errText}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  const content = data.choices?.[0]?.message?.content ?? "";
  globalLlmLogger?.({
    level: "info",
    category: "LLM-RES",
    message: `[${label}] ✓ ${config.provider.toUpperCase()} (${config.model}) responded in ${elapsedMs}ms (${content.length} chars)`,
    details: {
      label,
      provider: config.provider,
      model: config.model,
      elapsedMs,
      responseChars: content.length,
      responsePreview: content.slice(0, 400),
    },
  });

  return content;
}

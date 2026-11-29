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

/**
 * Native LLM Client supporting OpenRouter and NanoGPT with KV-cache headers and JSON mode.
 */
export async function callLLM(params: {
  config: LLMProviderConfig;
  messages: ChatMessage[];
  jsonMode?: boolean;
}): Promise<string> {
  const { config, messages, jsonMode } = params;
  const url = PROVIDER_ENDPOINTS[config.provider];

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

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${config.apiKey}`,
  };

  if (config.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://worldforge.local";
    headers["X-Title"] = "WorldForge RP";
  }

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: config.model,
      messages: formattedMessages,
      temperature: config.temperature ?? 0.75,
      max_tokens: config.maxTokens ?? 2048,
      ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`[${config.provider}] HTTP ${response.status}: ${errText}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  return data.choices?.[0]?.message?.content ?? "";
}

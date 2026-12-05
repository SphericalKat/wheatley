import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ProviderApi } from "@wheatley-ai/protocol";

/** One curated model option shown in the onboarding picker. */
export interface CuratedModel {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
}

/** One provider option shown in the onboarding picker. */
export interface ProviderChoice {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Primary secret name written to `secrets.yaml` and referenced in `config.yaml`. */
  readonly secretName: string | undefined;
  /** Environment variables checked during auto-discovery, in priority order. */
  readonly envVars: readonly string[];
  /** True when the provider requires an API key. */
  readonly requiresApiKey: boolean;
  /** Default OpenAI-compatible base URL for local/custom providers. */
  readonly defaultBaseUrl?: string;
  /** Wire protocol for custom/local providers. */
  readonly defaultApi?: ProviderApi;
  /** Curated model IDs verified against pi-ai built-ins when applicable. */
  readonly curatedModels: readonly CuratedModel[];
}

export const OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
export const OLLAMA_TAGS_URL = "http://127.0.0.1:11434/api/tags";

const RAW_PROVIDERS: readonly ProviderChoice[] = [
  {
    curatedModels: [
      {
        hint: "Recommended · balanced speed & capability",
        id: "claude-sonnet-5-5",
        label: "Claude Sonnet 5.5",
      },
      {
        hint: "Fast & reliable",
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
      },
      {
        hint: "Highest reasoning",
        id: "claude-opus-4-6",
        label: "Claude Opus 4.6",
      },
      {
        hint: "Lightweight & fast",
        id: "claude-haiku-4-5",
        label: "Claude Haiku 4.5",
      },
    ],
    description: "Claude models (Anthropic API)",
    envVars: ["ANTHROPIC_API_KEY"],
    id: "anthropic",
    name: "Anthropic",
    requiresApiKey: true,
    secretName: "ANTHROPIC_API_KEY",
  },
  {
    curatedModels: [
      {
        hint: "Recommended · flagship general model",
        id: "gpt-5.4",
        label: "GPT-5.4",
      },
      {
        hint: "Faster & lower cost",
        id: "gpt-5.4-mini",
        label: "GPT-5.4 mini",
      },
      { hint: "Strong coding & instructions", id: "gpt-4.1", label: "GPT-4.1" },
      { hint: "Multimodal classic", id: "gpt-4o", label: "GPT-4o" },
    ],
    description: "GPT models (OpenAI API)",
    envVars: ["OPENAI_API_KEY"],
    id: "openai",
    name: "OpenAI",
    requiresApiKey: true,
    secretName: "OPENAI_API_KEY",
  },
  {
    curatedModels: [
      {
        hint: "Recommended · strong reasoning & long context",
        id: "gemini-2.5-pro",
        label: "Gemini 2.5 Pro",
      },
      {
        hint: "Fast & cost-effective",
        id: "gemini-2.5-flash",
        label: "Gemini 2.5 Flash",
      },
      {
        hint: "Next-gen preview",
        id: "gemini-3-flash-preview",
        label: "Gemini 3 Flash Preview",
      },
    ],
    description: "Gemini models (Google AI Studio)",
    envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    id: "google",
    name: "Google Gemini",
    requiresApiKey: true,
    secretName: "GEMINI_API_KEY",
  },
  {
    curatedModels: [
      {
        hint: "Recommended · Claude Sonnet 5.5",
        id: "anthropic/claude-sonnet-5.5",
        label: "Claude Sonnet 5.5",
      },
      {
        hint: "Claude Sonnet 4.6",
        id: "anthropic/claude-sonnet-4.6",
        label: "Claude Sonnet 4.6",
      },
      { hint: "OpenAI GPT-5.4", id: "openai/gpt-5.4", label: "GPT-5.4" },
    ],
    description: "Multi-provider gateway (100+ models)",
    envVars: ["OPENROUTER_API_KEY"],
    id: "openrouter",
    name: "OpenRouter",
    requiresApiKey: true,
    secretName: "OPENROUTER_API_KEY",
  },
  {
    curatedModels: [
      {
        hint: "Recommended · flagship",
        id: "mistral-large-latest",
        label: "Mistral Large",
      },
      {
        hint: "Balanced",
        id: "mistral-medium-latest",
        label: "Mistral Medium",
      },
      {
        hint: "Fast & compact",
        id: "mistral-small-latest",
        label: "Mistral Small",
      },
      { hint: "Coding specialist", id: "codestral-latest", label: "Codestral" },
    ],
    description: "Mistral & Codestral models",
    envVars: ["MISTRAL_API_KEY"],
    id: "mistral",
    name: "Mistral",
    requiresApiKey: true,
    secretName: "MISTRAL_API_KEY",
  },
  {
    curatedModels: [
      {
        hint: "Recommended · fast open-weights",
        id: "openai/gpt-oss-120b",
        label: "GPT OSS 120B",
      },
      { hint: "Ultra-fast", id: "openai/gpt-oss-20b", label: "GPT OSS 20B" },
      { hint: "Qwen 3.8 27B", id: "qwen/qwen3.8-27b", label: "Qwen 3.8 27B" },
    ],
    description: "Ultra-fast LPU inference",
    envVars: ["GROQ_API_KEY"],
    id: "groq",
    name: "Groq",
    requiresApiKey: true,
    secretName: "GROQ_API_KEY",
  },
  {
    curatedModels: [
      { hint: "Recommended · latest Grok", id: "grok-4.7", label: "Grok 4.7" },
      { hint: "Grok 4.6", id: "grok-4.6", label: "Grok 4.6" },
      { hint: "Grok 4.5", id: "grok-4.5", label: "Grok 4.5" },
    ],
    description: "Grok models (xAI API)",
    envVars: ["XAI_API_KEY"],
    id: "xai",
    name: "xAI",
    requiresApiKey: true,
    secretName: "XAI_API_KEY",
  },
  {
    curatedModels: [
      { hint: "Popular local model", id: "llama3.2", label: "llama3.2" },
      {
        hint: "Strong local coding/chat",
        id: "qwen2.5:14b",
        label: "qwen2.5:14b",
      },
    ],
    defaultApi: "openai-completions",
    defaultBaseUrl: OLLAMA_DEFAULT_BASE_URL,
    description: "Local models (no API key required)",
    envVars: [],
    id: "ollama",
    name: "Ollama (Local)",
    requiresApiKey: false,
    secretName: undefined,
  },
  {
    curatedModels: [],
    defaultApi: "openai-completions",
    description: "Custom OpenAI-compatible endpoint (vLLM, LiteLLM, etc.)",
    envVars: [],
    id: "custom",
    name: "Custom OpenAI-compatible",
    requiresApiKey: false,
    secretName: "CUSTOM_API_KEY",
  },
];

let cachedProviders: readonly ProviderChoice[] | undefined;

/**
 * Returns the curated provider catalog with every built-in provider's recommended models verified against
 * `@earendil-works/pi-ai`. Any stale ID is filtered out automatically and replaced with pi-ai's live models if needed.
 */
export const getProviderCatalog = (): readonly ProviderChoice[] => {
  if (cachedProviders !== undefined) {
    return cachedProviders;
  }

  const models = builtinModels();

  cachedProviders = RAW_PROVIDERS.map((provider) => {
    if (provider.id === "ollama" || provider.id === "custom") {
      return provider;
    }

    const available = models.getModels(provider.id);

    if (available.length === 0) {
      return provider;
    }

    const availableById = new Map(available.map((model) => [model.id, model]));

    const verified = provider.curatedModels.filter((item) =>
      availableById.has(item.id)
    );

    if (verified.length > 0) {
      return { ...provider, curatedModels: verified };
    }

    return {
      ...provider,
      curatedModels: available.slice(0, 4).map((model) => ({
        id: model.id,
        label: model.name,
      })),
    };
  });

  return cachedProviders;
};

/** Finds a provider in the curated catalog by ID. */
export const findProvider = (id: string): ProviderChoice | undefined =>
  getProviderCatalog().find((provider) => provider.id === id);

/** Derives the default secret name for any provider ID (for example `ANTHROPIC_API_KEY`). */
export const secretNameForProvider = (providerId: string): string => {
  const known = findProvider(providerId);

  if (known?.secretName !== undefined) {
    return known.secretName;
  }

  const normalized = providerId
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]/gu, "_")
    .replace(/^_+/u, "");

  const safePrefix =
    normalized === "" || /^\d/u.test(normalized)
      ? `P_${normalized || "CUSTOM"}`
      : normalized;

  return `${safePrefix}_API_KEY`;
};

/** Returns the default recommended model ID for a provider, or `undefined` if none is curated. */
export const defaultModelForProvider = (
  providerId: string
): string | undefined => findProvider(providerId)?.curatedModels[0]?.id;

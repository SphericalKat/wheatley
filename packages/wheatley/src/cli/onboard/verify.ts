import type {
  DeploymentConfig,
  ProviderApi,
  ProviderConfig,
  ProviderOptions,
} from "@wheatley-ai/protocol";
import type { SecretReader } from "@wheatley-ai/sdk";

import { errorMessage } from "../../core/error-message.js";
import { createProviderModels } from "../../core/models.js";
import {
  findProvider,
  OLLAMA_DEFAULT_BASE_URL,
  secretNameForProvider,
} from "./catalog.js";

export const DEFAULT_VERIFY_TIMEOUT_MS = 12_000;
const SMOKE_TEST_MAX_TOKENS = 16;
const MIN_REDACT_LENGTH = 4;
const MAX_SUMMARY_LENGTH = 160;
const CLIPPED_SUMMARY_LENGTH = 157;
const MS_PER_SECOND = 1000;

/** Input to `verifyProviderModel`. */
export interface VerifyModelInput {
  readonly provider: string;
  readonly model: string;
  readonly apiKey: string | undefined;
  readonly baseUrl?: string;
  readonly api?: ProviderApi;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Validates a custom provider base URL and rejects embedded credentials. Returns an error message or `undefined`. */
export const validateBaseUrl = (raw: string): string | undefined => {
  const trimmed = raw.trim();

  if (trimmed === "") {
    return "Enter a base URL (for example http://127.0.0.1:11434/v1).";
  }

  let parsed: URL;

  try {
    parsed = new URL(trimmed);
  } catch {
    return "Enter a valid http:// or https:// URL.";
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "Base URL must start with http:// or https://.";
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return "Do not embed credentials in the base URL. Enter the API key in the key prompt instead.";
  }

  return undefined;
};

/** Returns a safe display version of a URL with credentials and query parameters stripped. */
export const sanitizeUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);

    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return raw;
  }
};

/** Outcome of the live provider/model smoke test. */
export type VerifyModelResult =
  | {
      readonly ok: true;
      readonly latencyMs: number;
    }
  | {
      readonly ok: false;
      readonly latencyMs: number;
      readonly summary: string;
      readonly hint: string;
    };

interface ErrorDiagnosis {
  readonly summary: string;
  readonly hint: string;
}

interface DiagnosisRule {
  readonly matches: readonly string[];
  readonly build: (
    input: VerifyModelInput,
    timeoutMs: number
  ) => ErrorDiagnosis;
}

const DIAGNOSIS_RULES: readonly DiagnosisRule[] = [
  {
    build: (input, timeoutMs) => ({
      hint:
        input.provider === "ollama"
          ? "Local models can take longer to cold-start. Make sure Ollama is running and the model is pulled."
          : "Check your internet connection or try again.",
      summary: `Request timed out after ${Math.round(timeoutMs / MS_PER_SECOND)}s.`,
    }),
    matches: ["timeout", "timed out"],
  },
  {
    build: (input) => ({
      hint: "Double-check that the API key was copied completely with no extra spaces.",
      summary: `Authentication failed (401): ${input.provider} rejected the API key.`,
    }),
    matches: [
      "401",
      "unauthorized",
      "invalid api key",
      "invalid_api_key",
      "authentication_error",
      "incorrect api key",
    ],
  },
  {
    build: (input) => ({
      hint: "Your API key may lack access to this model or billing may not be enabled.",
      summary: `Access denied (403) for ${input.provider}/${input.model}.`,
    }),
    matches: ["403", "forbidden", "permission"],
  },
  {
    build: (input) => ({
      hint:
        input.provider === "ollama"
          ? `Run "ollama pull ${input.model}" or pick an installed model.`
          : "Choose another model or verify the model ID for your account.",
      summary: `Model "${input.model}" was not found on ${input.provider} (404).`,
    }),
    matches: ["404", "not found", "model_not_found", "does not exist"],
  },
  {
    build: (input) => ({
      hint: "Your account hit a rate limit or has no remaining credits. Check your provider billing dashboard.",
      summary: `Rate limit or quota exceeded (429) on ${input.provider}.`,
    }),
    matches: ["429", "rate limit", "quota", "insufficient_quota"],
  },
  {
    build: (input) => ({
      hint:
        input.provider === "ollama"
          ? "Start Ollama (e.g. `ollama serve`) or verify the base URL."
          : "Check your internet connection, proxy settings, or custom base URL.",
      summary: `Could not reach ${input.baseUrl === undefined ? input.provider : sanitizeUrl(input.baseUrl)}.`,
    }),
    matches: [
      "econnrefused",
      "enotfound",
      "fetch failed",
      "network",
      "econnreset",
    ],
  },
];

const redactKey = (text: string, apiKey: string | undefined): string => {
  if (apiKey === undefined || apiKey.length < MIN_REDACT_LENGTH) {
    return text;
  }

  const variants = new Set<string>([
    apiKey,
    JSON.stringify(apiKey).slice(1, -1),
    encodeURIComponent(apiKey),
  ]);

  let result = text;

  for (const variant of variants) {
    if (variant.length >= MIN_REDACT_LENGTH) {
      result = result.replaceAll(variant, "[redacted]");
    }
  }

  return result;
};

const diagnoseError = (
  rawMessage: string,
  input: VerifyModelInput,
  timeoutMs: number
): ErrorDiagnosis => {
  const safe = redactKey(rawMessage, input.apiKey);
  const lower = safe.toLowerCase();

  for (const rule of DIAGNOSIS_RULES) {
    if (rule.matches.some((pattern) => lower.includes(pattern))) {
      return rule.build(input, timeoutMs);
    }
  }

  const firstLine = safe.split("\n")[0]?.trim() ?? "Unknown provider error";

  const clipped =
    firstLine.length > MAX_SUMMARY_LENGTH
      ? `${firstLine.slice(0, CLIPPED_SUMMARY_LENGTH)}...`
      : firstLine;

  return {
    hint: "You can re-enter your key, switch models, or save anyway and debug with `wheatley doctor`.",
    summary: clipped,
  };
};

const resolveEffectiveKey = (input: VerifyModelInput): string | undefined => {
  if (input.apiKey !== undefined && input.apiKey !== "") {
    return input.apiKey;
  }

  return input.provider === "ollama" ? "ollama" : undefined;
};

const buildVerifyConfig = (
  input: VerifyModelInput,
  secretName: string,
  includeCustomModel: boolean
): DeploymentConfig => {
  const isOllama = input.provider === "ollama";

  const baseURL =
    input.baseUrl ?? (isOllama ? OLLAMA_DEFAULT_BASE_URL : undefined);

  const needsOpenAiCompatApi =
    isOllama ||
    input.provider === "custom" ||
    findProvider(input.provider) === undefined;

  const api: ProviderApi | undefined =
    input.api ?? (needsOpenAiCompatApi ? "openai-completions" : undefined);

  const hasKey =
    (input.apiKey !== undefined && input.apiKey !== "") || isOllama;

  const options: ProviderOptions = {};

  if (hasKey) {
    options.apiKey = `{env:${secretName}}`;
  }

  if (baseURL !== undefined) {
    options.baseURL = baseURL;
  }

  const providerConfig: ProviderConfig = { options };

  if (api !== undefined) {
    providerConfig.api = api;
  }

  if (includeCustomModel) {
    providerConfig.models = { [input.model]: {} };
  }

  return {
    agents: {
      default: {
        model: `${input.provider}/${input.model}`,
      },
    },
    provider: {
      [input.provider]: providerConfig,
    },
    version: 1,
  };
};

const resolveFailureMessage = (
  stopReason: "error" | "aborted",
  message: string | undefined,
  timedOut: boolean
): string => {
  if (stopReason === "aborted" && timedOut) {
    return "Request timed out.";
  }

  if (message !== undefined && message.trim() !== "") {
    return message;
  }

  return stopReason === "aborted"
    ? "Request aborted."
    : "The provider returned an error.";
};

/**
 * Runs a minimal live completion against the selected provider and model to verify credentials and connectivity.
 * Never throws; returns a structured result with a plain-English diagnosis on failure.
 */
export const verifyProviderModel = async (
  input: VerifyModelInput
): Promise<VerifyModelResult> => {
  const startedAt = Date.now();
  const timeoutMs = input.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const secretName = secretNameForProvider(input.provider);
  const effectiveKey = resolveEffectiveKey(input);

  const secrets: SecretReader = {
    get: (name: string) => (name === secretName ? effectiveKey : undefined),
  };

  try {
    let config = buildVerifyConfig(input, secretName, false);
    let models = await createProviderModels(config, secrets);
    let resolved = models.getModel(input.provider, input.model);

    if (resolved === undefined) {
      config = buildVerifyConfig(input, secretName, true);
      models = await createProviderModels(config, secrets);
      resolved = models.getModel(input.provider, input.model);
    }

    if (resolved === undefined) {
      return {
        hint: "Choose a supported provider or enter a custom OpenAI-compatible base URL.",
        latencyMs: Date.now() - startedAt,
        ok: false,
        summary: `Model "${input.provider}/${input.model}" could not be resolved.`,
      };
    }

    if (input.baseUrl !== undefined) {
      const urlError = validateBaseUrl(input.baseUrl);

      if (urlError !== undefined) {
        return {
          hint: "Enter a valid http:// or https:// endpoint without embedded credentials.",
          latencyMs: Date.now() - startedAt,
          ok: false,
          summary: urlError,
        };
      }
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);

    const signal =
      input.signal === undefined
        ? timeoutSignal
        : AbortSignal.any([timeoutSignal, input.signal]);

    const response = await models.completeSimple(
      resolved,
      {
        messages: [
          {
            content: "Reply with OK.",
            role: "user",
            timestamp: Date.now(),
          },
        ],
      },
      {
        maxTokens: SMOKE_TEST_MAX_TOKENS,
        signal,
      }
    );

    const latencyMs = Date.now() - startedAt;

    if (response.stopReason === "error" || response.stopReason === "aborted") {
      if (input.signal?.aborted === true && !timeoutSignal.aborted) {
        return {
          hint: "Verification was cancelled.",
          latencyMs,
          ok: false,
          summary: "Verification cancelled.",
        };
      }

      const diagnosed = diagnoseError(
        resolveFailureMessage(
          response.stopReason,
          response.errorMessage,
          timeoutSignal.aborted
        ),
        input,
        timeoutMs
      );

      return {
        hint: diagnosed.hint,
        latencyMs,
        ok: false,
        summary: diagnosed.summary,
      };
    }

    return { latencyMs, ok: true };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;

    if (input.signal?.aborted === true) {
      return {
        hint: "Verification was cancelled.",
        latencyMs,
        ok: false,
        summary: "Verification cancelled.",
      };
    }

    const diagnosed = diagnoseError(errorMessage(error), input, timeoutMs);

    return {
      hint: diagnosed.hint,
      latencyMs,
      ok: false,
      summary: diagnosed.summary,
    };
  }
};

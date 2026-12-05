import { mkdir } from "node:fs/promises";
import path from "node:path";

import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type {
  AgentConfig,
  DaemonConfig,
  DeploymentConfig,
  FrontendBindingConfig,
  PluginConfig,
  ProviderApi,
  ProviderConfig,
  ProviderOptions,
  ThinkingLevel,
} from "@wheatley-ai/protocol";
import { Document, stringify } from "yaml";

import {
  readTextIfExists,
  writeFileAtomic,
} from "../../core/config/atomic-file.js";
import {
  CONFIG_FILE_MODE,
  CONFIG_FILE_NAME,
  SECRETS_FILE_NAME,
} from "../../core/config/config-store.js";
import {
  FileSecretStore,
  SECRETS_FILE_MODE,
} from "../../core/config/secret-store.js";
import { parseConfigText } from "../../core/config/validate.js";
import { AGENTS_DIR } from "../../core/deployment.js";
import { OLLAMA_DEFAULT_BASE_URL, secretNameForProvider } from "./catalog.js";

const DEFAULT_DAEMON_HOST = "127.0.0.1";
const DEFAULT_DAEMON_PORT = 7420;

const CONFIG_HEADER = [
  "# Wheatley Deployment settings (ADR 0004).",
  "# Save changes, then restart the changed Agent: wheatley restarts no Agent on its own.",
].join("\n");

const SECRETS_HEADER = [
  "# Wheatley secrets. Keep this file private (mode 0600).",
  "# An environment variable with the same name wins over a value here.",
].join("\n");

/** Messaging channel configuration collected in Advanced onboarding. */
export type ChannelDraft =
  | {
      readonly type: "telegram";
      readonly botToken: string;
      readonly allowedChatIds: readonly string[];
    }
  | {
      readonly type: "slack";
      readonly botToken: string;
      readonly appToken: string;
      readonly allowedChatIds: readonly string[];
    }
  | {
      readonly type: "discord";
      readonly botToken: string;
      readonly allowedChatIds: readonly string[];
    };

/** Full draft collected by interactive or non-interactive onboarding before writing to disk. */
export interface OnboardingDraft {
  readonly agent: string;
  readonly provider: string;
  readonly model: string;
  /** Secret name referenced in `config.yaml` (omitted for keyless providers like Ollama). */
  readonly secretName: string | undefined;
  /** Secret value to persist into `secrets.yaml` (omitted if keeping existing or using env only). */
  readonly apiKeyToSave: string | undefined;
  readonly baseUrl: string | undefined;
  readonly api: ProviderApi | undefined;
  readonly thinking: ThinkingLevel | undefined;
  readonly instructions: string | undefined;
  readonly daemonHost: string | undefined;
  readonly daemonPort: number | undefined;
  readonly channel: ChannelDraft | undefined;
  readonly enableWebSearch: boolean;
  readonly reset: boolean;
}

/** Structured output produced by `buildOnboardingOutput`. */
export interface OnboardingOutput {
  readonly config: DeploymentConfig;
  readonly secretsToSave: Readonly<Record<string, string>>;
}

/** Result of writing onboarding files to disk. */
export interface WriteOnboardingResult {
  readonly configFile: string;
  readonly secretsFile: string;
  readonly savedSecrets: readonly string[];
  readonly config: DeploymentConfig;
}

interface ChannelBindingOutput {
  readonly binding: FrontendBindingConfig;
  readonly secrets: Readonly<Record<string, string>>;
}

const isKnownBuiltinModel = (providerId: string, modelId: string): boolean =>
  builtinModels().getModel(providerId, modelId) !== undefined;

const upsertFrontend = (
  existing: readonly FrontendBindingConfig[] | undefined,
  binding: FrontendBindingConfig
): FrontendBindingConfig[] => {
  const next = (existing ?? []).filter((item) => item.id !== binding.id);

  next.push(binding);

  return next;
};

const buildChannelBinding = (channel: ChannelDraft): ChannelBindingOutput => {
  if (channel.type === "telegram") {
    return {
      binding: {
        config: {
          allowedChatIds: [...channel.allowedChatIds],
          botToken: { secret: "TELEGRAM_BOT_TOKEN" },
        },
        id: "telegram",
        type: "telegram",
      },
      secrets: {
        TELEGRAM_BOT_TOKEN: channel.botToken,
      },
    };
  }

  if (channel.type === "slack") {
    return {
      binding: {
        config: {
          allowedChatIds: [...channel.allowedChatIds],
          appToken: { secret: "SLACK_APP_TOKEN" },
          botToken: { secret: "SLACK_BOT_TOKEN" },
          transport: "socket",
        },
        id: "slack",
        type: "slack",
      },
      secrets: {
        SLACK_APP_TOKEN: channel.appToken,
        SLACK_BOT_TOKEN: channel.botToken,
      },
    };
  }

  return {
    binding: {
      config: {
        allowedChatIds: [...channel.allowedChatIds],
        tokenSecret: "DISCORD_BOT_TOKEN",
      },
      id: "discord",
      type: "discord",
    },
    secrets: {
      DISCORD_BOT_TOKEN: channel.botToken,
    },
  };
};

const resolveProviderBaseUrl = (
  existingProvider: ProviderConfig | undefined,
  draft: OnboardingDraft
): string | undefined => {
  if (draft.baseUrl !== undefined) {
    return draft.baseUrl;
  }

  if (existingProvider?.options?.baseURL !== undefined) {
    return existingProvider.options.baseURL;
  }

  return draft.provider === "ollama" ? OLLAMA_DEFAULT_BASE_URL : undefined;
};

const resolveProviderApi = (
  existingProvider: ProviderConfig | undefined,
  draft: OnboardingDraft,
  baseURL: string | undefined
): ProviderApi | undefined => {
  if (draft.api !== undefined) {
    return draft.api;
  }

  if (existingProvider?.api !== undefined) {
    return existingProvider.api;
  }

  return draft.provider === "ollama" || baseURL !== undefined
    ? "openai-completions"
    : undefined;
};

const buildProviderEntry = (
  existingProvider: ProviderConfig | undefined,
  draft: OnboardingDraft
): ProviderConfig => {
  const baseURL = resolveProviderBaseUrl(existingProvider, draft);
  const api = resolveProviderApi(existingProvider, draft, baseURL);

  const needsModelEntry =
    draft.provider === "ollama" ||
    baseURL !== undefined ||
    !isKnownBuiltinModel(draft.provider, draft.model);

  const existingModels = existingProvider?.models;

  const models = needsModelEntry
    ? {
        ...existingModels,
        [draft.model]: existingModels?.[draft.model] ?? {},
      }
    : existingModels;

  const nextOptions: ProviderOptions = { ...existingProvider?.options };

  if (draft.secretName !== undefined) {
    nextOptions.apiKey = `{env:${draft.secretName}}`;
  }

  if (baseURL !== undefined) {
    nextOptions.baseURL = baseURL;
  }

  const entry: ProviderConfig = { ...existingProvider };

  if (api !== undefined) {
    entry.api = api;
  }

  if (models !== undefined) {
    entry.models = models;
  }

  if (Object.keys(nextOptions).length > 0) {
    entry.options = nextOptions;
  }

  return entry;
};

const upsertWebSearchPlugin = (
  existing: readonly PluginConfig[] | undefined
): PluginConfig[] => {
  const list = [...(existing ?? [])];
  const index = list.findIndex((item) => item.source === "web-search");

  if (index === -1) {
    list.push({ enabled: true, source: "web-search" });
  } else {
    const current = list[index];

    if (current !== undefined) {
      list[index] = { ...current, enabled: true };
    }
  }

  return list;
};

const buildDaemonConfig = (
  base: DeploymentConfig | undefined,
  draft: OnboardingDraft
): DaemonConfig | undefined => {
  const host = draft.daemonHost ?? base?.daemon?.host;
  const port = draft.daemonPort ?? base?.daemon?.port;

  const includeDaemon =
    base?.daemon !== undefined ||
    (host !== undefined && host !== DEFAULT_DAEMON_HOST) ||
    (port !== undefined && port !== DEFAULT_DAEMON_PORT);

  if (!includeDaemon) {
    return undefined;
  }

  const daemon: DaemonConfig = { ...base?.daemon };

  if (host !== undefined) {
    daemon.host = host;
  }

  if (port !== undefined) {
    daemon.port = port;
  }

  return daemon;
};

const buildAgentEntry = (
  existingAgent: AgentConfig | undefined,
  draft: OnboardingDraft,
  frontends: readonly FrontendBindingConfig[] | undefined
): AgentConfig => {
  const plugins = draft.enableWebSearch
    ? upsertWebSearchPlugin(existingAgent?.plugins)
    : existingAgent?.plugins;

  const trimmedInstructions = draft.instructions?.trim();

  const agentConfig: AgentConfig = {
    ...existingAgent,
    model: `${draft.provider}/${draft.model}`,
    permissionPolicy: existingAgent?.permissionPolicy ?? [
      { action: "allow", tool: "read_file" },
    ],
  };

  if (frontends !== undefined) {
    agentConfig.frontends = [...frontends];
  }

  if (trimmedInstructions !== undefined && trimmedInstructions !== "") {
    agentConfig.instructions = trimmedInstructions;
  }

  if (plugins !== undefined) {
    agentConfig.plugins = plugins;
  }

  if (draft.thinking !== undefined) {
    agentConfig.thinking = draft.thinking;
  }

  return agentConfig;
};

/**
 * Builds a schema-valid `DeploymentConfig` and the map of secrets to persist from an `OnboardingDraft`.
 * Preserves existing agents, providers, and settings unless `draft.reset` is true.
 */
export const buildOnboardingOutput = (
  existing: DeploymentConfig | undefined,
  draft: OnboardingDraft
): OnboardingOutput => {
  const base = draft.reset ? undefined : existing;
  const secretsToSave: Record<string, string> = {};

  if (
    draft.secretName !== undefined &&
    draft.apiKeyToSave !== undefined &&
    draft.apiKeyToSave !== ""
  ) {
    secretsToSave[draft.secretName] = draft.apiKeyToSave;
  }

  const existingAgent = base?.agents[draft.agent];
  let frontends = existingAgent?.frontends;

  if (draft.channel !== undefined) {
    const channelOutput = buildChannelBinding(draft.channel);

    frontends = upsertFrontend(frontends, channelOutput.binding);
    Object.assign(secretsToSave, channelOutput.secrets);
  }

  const agentConfig = buildAgentEntry(existingAgent, draft, frontends);

  const providerEntry = buildProviderEntry(
    base?.provider?.[draft.provider],
    draft
  );

  const daemon = buildDaemonConfig(base, draft);

  const config: DeploymentConfig = {
    agents: {
      ...base?.agents,
      [draft.agent]: agentConfig,
    },
    provider: {
      ...base?.provider,
      [draft.provider]: providerEntry,
    },
    version: 1,
  };

  if (daemon !== undefined) {
    config.daemon = daemon;
  }

  if (base?.webhooks !== undefined) {
    config.webhooks = base.webhooks;
  }

  return { config, secretsToSave };
};

const renderConfigYaml = (config: DeploymentConfig): string =>
  `${CONFIG_HEADER}\n${stringify(config)}`;

const renderFreshSecretsYaml = (
  secretsToSave: Readonly<Record<string, string>>,
  hintSecretName: string | undefined
): string => {
  const entries = Object.entries(secretsToSave);

  if (entries.length === 0) {
    const hint =
      hintSecretName === undefined
        ? ""
        : `# ${hintSecretName}: <your API key>\n`;

    return `${SECRETS_HEADER}\n${hint}`;
  }

  const doc = new Document(secretsToSave);

  return `${SECRETS_HEADER}\n${doc.toString()}`;
};

/**
 * Validates the generated config against `DeploymentConfigSchema`, then atomically writes `config.yaml`,
 * updates or creates `secrets.yaml` (`0600`), and creates the Agent folder.
 */
export const writeOnboardingFiles = async (
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  existing: DeploymentConfig | undefined,
  draft: OnboardingDraft
): Promise<WriteOnboardingResult> => {
  const configFile = path.join(home, CONFIG_FILE_NAME);
  const secretsFile = path.join(home, SECRETS_FILE_NAME);
  const { config, secretsToSave } = buildOnboardingOutput(existing, draft);
  const yamlText = renderConfigYaml(config);
  const parsed = parseConfigText(yamlText);

  if (!parsed.ok) {
    const details = parsed.issues
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ");

    throw new Error(`Generated config.yaml failed validation: ${details}`);
  }

  await mkdir(path.join(home, AGENTS_DIR, draft.agent), { recursive: true });
  await writeFileAtomic(configFile, yamlText, CONFIG_FILE_MODE);

  const savedSecrets = Object.keys(secretsToSave);

  if (draft.reset) {
    const freshSecrets = renderFreshSecretsYaml(
      secretsToSave,
      draft.secretName ?? secretNameForProvider(draft.provider)
    );

    await writeFileAtomic(secretsFile, freshSecrets, SECRETS_FILE_MODE);
  } else if (savedSecrets.length > 0) {
    const store = await FileSecretStore.open({
      env,
      file: secretsFile,
      references: () => new Map(),
    });

    for (const [name, value] of Object.entries(secretsToSave)) {
      // oxlint-disable-next-line no-await-in-loop -- FileSecretStore serializes writes to secrets.yaml.
      await store.set(name, value);
    }
  } else if ((await readTextIfExists(secretsFile)) === undefined) {
    const template = renderFreshSecretsYaml({}, draft.secretName);

    await writeFileAtomic(secretsFile, template, SECRETS_FILE_MODE);
  }

  return {
    config: parsed.config,
    configFile,
    savedSecrets,
    secretsFile,
  };
};

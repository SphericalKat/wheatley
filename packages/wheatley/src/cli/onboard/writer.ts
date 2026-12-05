import { chmod, lstat, mkdir } from "node:fs/promises";
import path from "node:path";

import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { decode, isJsonValue, SecretNameSchema } from "@wheatley-ai/protocol";
import type {
  AgentConfig,
  DaemonConfig,
  DeploymentConfig,
  FrontendBindingConfig,
  JsonObject,
  PluginConfig,
  ProviderApi,
  ProviderConfig,
  ProviderOptions,
  ThinkingLevel,
} from "@wheatley-ai/protocol";
import { Type } from "typebox";
import { Document, parseDocument, stringify } from "yaml";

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
import { patchDocument } from "../../core/config/yaml-patch.js";
import { AGENTS_DIR } from "../../core/deployment.js";
import { isJsonObject } from "../../plugins/guards.js";
import {
  findProvider,
  OLLAMA_DEFAULT_BASE_URL,
  secretNameForProvider,
} from "./catalog.js";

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

/** Metadata about the existing on-disk config observed at discovery time. */
export interface WriteOnboardingMeta {
  readonly existingInvalid?: boolean;
  readonly existingRawConfig?: string;
}

/** Result of writing onboarding files to disk. */
export interface WriteOnboardingResult {
  readonly configFile: string;
  readonly secretsFile: string;
  readonly savedSecrets: readonly string[];
  readonly config: DeploymentConfig;
  readonly secretsModeOk: boolean;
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
  const list = [...(existing ?? [])];
  const index = list.findIndex((item) => item.id === binding.id);

  if (index === -1) {
    list.push(binding);
  } else {
    list[index] = binding;
  }

  return list;
};

const SecretObjectRefSchema = Type.Object({ secret: SecretNameSchema });

const ExistingChannelSecretsSchema = Type.Object({
  appToken: Type.Optional(SecretObjectRefSchema),
  botToken: Type.Optional(SecretObjectRefSchema),
  tokenSecret: Type.Optional(SecretNameSchema),
});

const channelSecretName = (
  agent: string,
  baseName: string,
  existingBinding: FrontendBindingConfig | undefined,
  field: "appToken" | "botToken" | "tokenSecret"
): string => {
  if (existingBinding !== undefined && isJsonValue(existingBinding.config)) {
    const parsed = decode(ExistingChannelSecretsSchema, existingBinding.config);

    if (parsed.ok) {
      if (field === "tokenSecret" && parsed.value.tokenSecret !== undefined) {
        return parsed.value.tokenSecret;
      }

      if (field === "botToken" && parsed.value.botToken !== undefined) {
        return parsed.value.botToken.secret;
      }

      if (field === "appToken" && parsed.value.appToken !== undefined) {
        return parsed.value.appToken.secret;
      }
    }
  }

  if (agent === "default") {
    return baseName;
  }

  const normalized = agent
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]/gu, "_")
    .replace(/^_+/u, "");

  const safePrefix =
    normalized === "" || /^\d/u.test(normalized)
      ? `AGENT_${normalized || "CUSTOM"}`
      : normalized;

  return `${safePrefix}_${baseName}`;
};

const existingChannelConfig = (
  existingBinding: FrontendBindingConfig | undefined
): JsonObject =>
  existingBinding !== undefined && isJsonObject(existingBinding.config)
    ? existingBinding.config
    : {};

const buildChannelBinding = (
  agent: string,
  channel: ChannelDraft,
  existingFrontends: readonly FrontendBindingConfig[] | undefined
): ChannelBindingOutput => {
  const existingBinding = existingFrontends?.find(
    (item) => item.id === channel.type
  );

  const matchingBinding =
    existingBinding?.type === channel.type ? existingBinding : undefined;

  const existingConfig = existingChannelConfig(matchingBinding);

  if (channel.type === "telegram") {
    const botSecret = channelSecretName(
      agent,
      "TELEGRAM_BOT_TOKEN",
      matchingBinding,
      "botToken"
    );

    return {
      binding: {
        ...matchingBinding,
        config: {
          ...existingConfig,
          allowedChatIds: [...channel.allowedChatIds],
          botToken: { secret: botSecret },
        },
        id: "telegram",
        type: "telegram",
      },
      secrets: {
        [botSecret]: channel.botToken,
      },
    };
  }

  if (channel.type === "slack") {
    const botSecret = channelSecretName(
      agent,
      "SLACK_BOT_TOKEN",
      matchingBinding,
      "botToken"
    );

    const appSecret = channelSecretName(
      agent,
      "SLACK_APP_TOKEN",
      matchingBinding,
      "appToken"
    );

    return {
      binding: {
        ...matchingBinding,
        config: {
          transport: "socket",
          ...existingConfig,
          allowedChatIds: [...channel.allowedChatIds],
          appToken: { secret: appSecret },
          botToken: { secret: botSecret },
        },
        id: "slack",
        type: "slack",
      },
      secrets: {
        [appSecret]: channel.appToken,
        [botSecret]: channel.botToken,
      },
    };
  }

  const discordSecret = channelSecretName(
    agent,
    "DISCORD_BOT_TOKEN",
    matchingBinding,
    "tokenSecret"
  );

  return {
    binding: {
      ...matchingBinding,
      config: {
        ...existingConfig,
        allowedChatIds: [...channel.allowedChatIds],
        tokenSecret: discordSecret,
      },
      id: "discord",
      type: "discord",
    },
    secrets: {
      [discordSecret]: channel.botToken,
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
  draft: OnboardingDraft
): ProviderApi | undefined => {
  if (draft.api !== undefined) {
    return draft.api;
  }

  if (existingProvider?.api !== undefined) {
    return existingProvider.api;
  }

  const needsOpenAiCompatApi =
    draft.provider === "ollama" ||
    draft.provider === "custom" ||
    findProvider(draft.provider) === undefined;

  return needsOpenAiCompatApi ? "openai-completions" : undefined;
};

const buildProviderEntry = (
  existingProvider: ProviderConfig | undefined,
  draft: OnboardingDraft
): ProviderConfig => {
  const baseURL = resolveProviderBaseUrl(existingProvider, draft);
  const api = resolveProviderApi(existingProvider, draft);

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

  if (draft.secretName === undefined) {
    delete nextOptions.apiKey;
  } else {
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
    const channelOutput = buildChannelBinding(
      draft.agent,
      draft.channel,
      frontends
    );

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

const PERM_MODULO = 0o1000;

const renderConfigYaml = (
  config: DeploymentConfig,
  existingRawConfig: string | undefined,
  reset: boolean
): string => {
  if (!reset && existingRawConfig !== undefined && isJsonValue(config)) {
    const doc = parseDocument(existingRawConfig);

    if (doc.errors.length === 0) {
      patchDocument(doc, config);

      return doc.toString();
    }
  }

  return `${CONFIG_HEADER}\n${stringify(config)}`;
};

const ensureSecretsFileMode = async (secretsFile: string): Promise<boolean> => {
  if (process.platform === "win32") {
    return true;
  }

  try {
    const info = await lstat(secretsFile);

    if (!info.isFile()) {
      return false;
    }

    const mode = info.mode % PERM_MODULO;

    if (mode !== SECRETS_FILE_MODE) {
      await chmod(secretsFile, SECRETS_FILE_MODE);
    }

    return true;
  } catch {
    return false;
  }
};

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
 * Validates the generated config against `DeploymentConfigSchema`, then atomically writes `secrets.yaml` (`0600`)
 * and `config.yaml` (`0644`), rolling back `secrets.yaml` if the second write fails.
 */
export const writeOnboardingFiles = async (
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  existing: DeploymentConfig | undefined,
  draft: OnboardingDraft,
  meta: WriteOnboardingMeta = {}
): Promise<WriteOnboardingResult> => {
  if (!draft.reset && meta.existingInvalid === true) {
    throw new Error(
      "Refusing to overwrite an invalid config.yaml without Reset. Fix config.yaml manually or run with --reset."
    );
  }

  const configFile = path.join(home, CONFIG_FILE_NAME);
  const secretsFile = path.join(home, SECRETS_FILE_NAME);

  if (!draft.reset && meta.existingRawConfig !== undefined) {
    const currentRaw = await readTextIfExists(configFile);

    if (currentRaw !== meta.existingRawConfig) {
      throw new Error(
        "config.yaml changed while onboarding was open. Re-run `wheatley onboard` to reload the latest file."
      );
    }
  }

  const { config, secretsToSave } = buildOnboardingOutput(existing, draft);

  const yamlText = renderConfigYaml(
    config,
    meta.existingRawConfig,
    draft.reset
  );

  const parsed = parseConfigText(yamlText);

  if (!parsed.ok) {
    const details = parsed.issues
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ");

    throw new Error(`Generated config.yaml failed validation: ${details}`);
  }

  const savedSecrets = Object.keys(secretsToSave);
  const priorSecretsRaw = await readTextIfExists(secretsFile);

  // Pre-open FileSecretStore before mutating anything so invalid secrets.yaml fails cleanly without partial writes.
  let secretStore: FileSecretStore | undefined;

  if (!draft.reset && savedSecrets.length > 0) {
    secretStore = await FileSecretStore.open({
      env,
      file: secretsFile,
      references: () => new Map(),
    });
  }

  await mkdir(path.join(home, AGENTS_DIR, draft.agent), { recursive: true });

  if (draft.reset) {
    const freshSecrets = renderFreshSecretsYaml(
      secretsToSave,
      draft.secretName ?? secretNameForProvider(draft.provider)
    );

    await writeFileAtomic(secretsFile, freshSecrets, SECRETS_FILE_MODE);
  } else if (secretStore !== undefined) {
    for (const [name, value] of Object.entries(secretsToSave)) {
      // oxlint-disable-next-line no-await-in-loop -- FileSecretStore serializes writes to secrets.yaml.
      await secretStore.set(name, value);
    }
  } else if (priorSecretsRaw === undefined) {
    const template = renderFreshSecretsYaml({}, draft.secretName);

    await writeFileAtomic(secretsFile, template, SECRETS_FILE_MODE);
  }

  try {
    await writeFileAtomic(configFile, yamlText, CONFIG_FILE_MODE);
  } catch (error) {
    if (priorSecretsRaw !== undefined) {
      try {
        await writeFileAtomic(secretsFile, priorSecretsRaw, SECRETS_FILE_MODE);
      } catch {
        // Best-effort rollback of secrets.yaml; rethrow the primary config write error.
      }
    }

    throw error;
  }

  const secretsModeOk = await ensureSecretsFileMode(secretsFile);

  return {
    config: parsed.config,
    configFile,
    savedSecrets,
    secretsFile,
    secretsModeOk,
  };
};

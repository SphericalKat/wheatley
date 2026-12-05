import { createServer } from "node:net";
import path from "node:path";

import { decode, isJsonValue, parseModelId } from "@wheatley-ai/protocol";
import type { DeploymentConfig } from "@wheatley-ai/protocol";
import { Type } from "typebox";

import { readTextIfExists } from "../../core/config/atomic-file.js";
import {
  CONFIG_FILE_NAME,
  SECRETS_FILE_NAME,
} from "../../core/config/config-store.js";
import { FileSecretStore } from "../../core/config/secret-store.js";
import { parseConfigText } from "../../core/config/validate.js";
import { errorMessage } from "../../core/error-message.js";
import { getProviderCatalog, OLLAMA_TAGS_URL } from "./catalog.js";

const OLLAMA_PROBE_TIMEOUT_MS = 800;
const PORT_CHECK_TIMEOUT_MS = 1000;
const DEFAULT_DAEMON_HOST = "127.0.0.1";
const DEFAULT_DAEMON_PORT = 7420;

/** Credential status discovered for one provider before asking the user. */
export interface DiscoveredCredential {
  readonly source: "both" | "env" | "file" | "none";
  /** The env var name that matched, when `source` is `"env"` or `"both"`. */
  readonly envVar: string | undefined;
  /** The env var value, when present in the shell environment. */
  readonly envValue: string | undefined;
  /** The secret name in `secrets.yaml`, when present in the file. */
  readonly fileSecretName: string | undefined;
}

/** Local Ollama discovery result. */
export interface OllamaDiscovery {
  readonly running: boolean;
  readonly models: readonly string[];
}

/** Summary of an existing `config.yaml` for idempotent re-runs. */
export interface ExistingSetup {
  readonly configFile: string;
  readonly rawConfig: string;
  readonly valid: boolean;
  readonly config: DeploymentConfig | undefined;
  readonly primaryAgent: string | undefined;
  readonly primaryModel: string | undefined;
  readonly agentNames: readonly string[];
  readonly frontends: readonly string[];
  readonly plugins: readonly string[];
  readonly daemonHost: string;
  readonly daemonPort: number;
  readonly errorSummary: string | undefined;
}

/** Complete environment discovery snapshot run at onboarding start. */
export interface EnvironmentDiscovery {
  readonly home: string;
  readonly configFile: string;
  readonly secretsFile: string;
  readonly existing: ExistingSetup | undefined;
  readonly secretsValid: boolean;
  readonly secretsError: string | undefined;
  readonly fileSecretNames: ReadonlySet<string>;
  readonly credentials: ReadonlyMap<string, DiscoveredCredential>;
  readonly ollama: OllamaDiscovery;
  /** Reads a secret value from env or `secrets.yaml` (used only for live verification). */
  readonly readSecret: (name: string) => string | undefined;
  /** Reads a secret value specifically from `secrets.yaml` (ignoring env vars). */
  readonly readFileSecret: (name: string) => string | undefined;
}

/** Result of checking whether a TCP host:port is free to bind. */
export interface PortCheckResult {
  readonly available: boolean;
  readonly reason: string | undefined;
}

const OllamaTagsSchema = Type.Object({
  models: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String({ minLength: 1 }),
      })
    )
  ),
});

const probeOllama = async (
  fetchFn: typeof globalThis.fetch
): Promise<OllamaDiscovery> => {
  try {
    const response = await fetchFn(OLLAMA_TAGS_URL, {
      signal: AbortSignal.timeout(OLLAMA_PROBE_TIMEOUT_MS),
    });

    if (!response.ok) {
      return { models: [], running: false };
    }

    const body: unknown = await response.json();

    if (!isJsonValue(body)) {
      return { models: [], running: true };
    }

    const decoded = decode(OllamaTagsSchema, body);

    if (!decoded.ok) {
      return { models: [], running: true };
    }

    return {
      models: (decoded.value.models ?? []).map((item) => item.name),
      running: true,
    };
  } catch {
    return { models: [], running: false };
  }
};

const nonEmptyEnv = (
  env: Readonly<Record<string, string | undefined>>,
  name: string
): string | undefined => {
  const value = env[name]?.trim();

  return value !== undefined && value !== "" ? value : undefined;
};

const noFileSecret = (): string | undefined => undefined;

const loadFileSecrets = async (
  secretsFile: string,
  env: Readonly<Record<string, string | undefined>>
): Promise<{
  readonly valid: boolean;
  readonly error: string | undefined;
  readonly names: ReadonlySet<string>;
  readonly read: (name: string) => string | undefined;
  readonly readFile: (name: string) => string | undefined;
}> => {
  try {
    const fileOnlyStore = await FileSecretStore.open({
      env: {},
      file: secretsFile,
      references: () => new Map(),
    });

    const list = await fileOnlyStore.list();

    const names = new Set(
      list
        .filter((item) => {
          const val = fileOnlyStore.get(item.name);

          return val !== undefined && val.trim() !== "";
        })
        .map((item) => item.name)
    );

    const readFile = (name: string): string | undefined => {
      const val = fileOnlyStore.get(name)?.trim();

      return val !== undefined && val !== "" ? val : undefined;
    };

    return {
      error: undefined,
      names,
      read: (name) => nonEmptyEnv(env, name) ?? readFile(name),
      readFile,
      valid: true,
    };
  } catch (error) {
    return {
      error: errorMessage(error),
      names: new Set(),
      read: (name) => nonEmptyEnv(env, name),
      readFile: noFileSecret,
      valid: false,
    };
  }
};

const summarizeExisting = (configFile: string, raw: string): ExistingSetup => {
  const parsed = parseConfigText(raw);

  if (!parsed.ok) {
    return {
      agentNames: [],
      config: undefined,
      configFile,
      daemonHost: DEFAULT_DAEMON_HOST,
      daemonPort: DEFAULT_DAEMON_PORT,
      errorSummary: parsed.issues.map((issue) => issue.message).join("; "),
      frontends: [],
      plugins: [],
      primaryAgent: undefined,
      primaryModel: undefined,
      rawConfig: raw,
      valid: false,
    };
  }

  const { config } = parsed;
  const agentNames = Object.keys(config.agents);

  const primaryAgent = agentNames.includes("default")
    ? "default"
    : agentNames[0];

  const primaryConfig =
    primaryAgent === undefined ? undefined : config.agents[primaryAgent];

  const frontends: string[] = [];
  const plugins: string[] = [];

  for (const agentConfig of Object.values(config.agents)) {
    for (const binding of agentConfig.frontends ?? []) {
      if (binding.enabled !== false) {
        frontends.push(`${binding.type} (${binding.id})`);
      }
    }

    for (const plugin of agentConfig.plugins ?? []) {
      if (plugin.enabled !== false) {
        plugins.push(plugin.source);
      }
    }
  }

  return {
    agentNames,
    config,
    configFile,
    daemonHost: config.daemon?.host ?? DEFAULT_DAEMON_HOST,
    daemonPort: config.daemon?.port ?? DEFAULT_DAEMON_PORT,
    errorSummary: undefined,
    frontends,
    plugins,
    primaryAgent,
    primaryModel: primaryConfig?.model,
    rawConfig: raw,
    valid: true,
  };
};

const discoverProviderCredential = (
  envVars: readonly string[],
  secretName: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  fileSecrets: ReadonlySet<string>
): DiscoveredCredential => {
  let envVar: string | undefined;
  let envValue: string | undefined;

  for (const candidate of envVars) {
    const value = env[candidate]?.trim();

    if (value !== undefined && value !== "") {
      envVar = candidate;
      envValue = value;
      break;
    }
  }

  const fileCandidates = [
    ...(secretName === undefined ? [] : [secretName]),
    ...envVars,
  ];

  const fileSecretName = fileCandidates.find((name) => fileSecrets.has(name));
  const hasEnv = envValue !== undefined;
  const hasFile = fileSecretName !== undefined;

  let source: DiscoveredCredential["source"] = "none";

  if (hasEnv && hasFile) {
    source = "both";
  } else if (hasEnv) {
    source = "env";
  } else if (hasFile) {
    source = "file";
  }

  return { envValue, envVar, fileSecretName, source };
};

/** Options for `discoverEnvironment`. */
export interface DiscoverOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly skipOllamaProbe?: boolean;
}

/**
 * Inspects `home` (`config.yaml`, `secrets.yaml`), environment variables, and local Ollama before prompting the user.
 */
export const discoverEnvironment = async (
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  options: DiscoverOptions = {}
): Promise<EnvironmentDiscovery> => {
  const configFile = path.join(home, CONFIG_FILE_NAME);
  const secretsFile = path.join(home, SECRETS_FILE_NAME);

  const [rawConfig, loadedSecrets, ollama] = await Promise.all([
    readTextIfExists(configFile),
    loadFileSecrets(secretsFile, env),
    options.skipOllamaProbe === true
      ? Promise.resolve<OllamaDiscovery>({ models: [], running: false })
      : probeOllama(options.fetch ?? globalThis.fetch),
  ]);

  const fileSecretNames = loadedSecrets.names;

  const existing =
    rawConfig === undefined
      ? undefined
      : summarizeExisting(configFile, rawConfig);

  const credentials = new Map<string, DiscoveredCredential>();

  for (const provider of getProviderCatalog()) {
    credentials.set(
      provider.id,
      discoverProviderCredential(
        provider.envVars,
        provider.secretName,
        env,
        fileSecretNames
      )
    );
  }

  return {
    configFile,
    credentials,
    existing,
    fileSecretNames,
    home,
    ollama,
    readFileSecret: loadedSecrets.readFile,
    readSecret: loadedSecrets.read,
    secretsError: loadedSecrets.error,
    secretsFile,
    secretsValid: loadedSecrets.valid,
  };
};

/** Picks the best initial provider ID based on existing config, detected env/secrets, or running Ollama. */
export const defaultProviderFromDiscovery = (
  discovery: EnvironmentDiscovery
): string => {
  if (discovery.existing?.primaryModel !== undefined) {
    const { provider } = parseModelId(discovery.existing.primaryModel);

    if (provider !== "") {
      return provider;
    }
  }

  for (const provider of getProviderCatalog()) {
    const cred = discovery.credentials.get(provider.id);

    if (cred !== undefined && cred.source !== "none") {
      return provider.id;
    }
  }

  if (discovery.ollama.running && discovery.ollama.models.length > 0) {
    return "ollama";
  }

  return "anthropic";
};

/** Tests whether `host:port` is free to bind by briefly opening and closing a TCP server. */
export const checkPortAvailable = async (
  host: string,
  port: number
): Promise<PortCheckResult> => {
  const { promise, resolve } = Promise.withResolvers<PortCheckResult>();
  const server = createServer();

  const timer = setTimeout(() => {
    server.close();
    resolve({
      available: false,
      reason: `Timed out checking ${host}:${port}`,
    });
  }, PORT_CHECK_TIMEOUT_MS);

  server.once("error", (error: NodeJS.ErrnoException) => {
    clearTimeout(timer);

    if (error.code === "EADDRINUSE") {
      resolve({
        available: false,
        reason: `Port ${port} on ${host} is already in use`,
      });
    } else if (error.code === "EACCES") {
      resolve({
        available: false,
        reason: `Permission denied to bind ${host}:${port}`,
      });
    } else {
      resolve({
        available: false,
        reason: error.message,
      });
    }
  });

  server.once("listening", () => {
    clearTimeout(timer);
    server.close(() => {
      resolve({ available: true, reason: undefined });
    });
  });

  server.listen(port, host);

  return await promise;
};

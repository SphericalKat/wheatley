import { chmod, lstat, mkdir, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { styleText } from "node:util";

import type { Api, Model } from "@earendil-works/pi-ai";
import { parseModelId } from "@wheatley-ai/protocol";
import type { DeploymentConfig } from "@wheatley-ai/protocol";
import type { SecretReader } from "@wheatley-ai/sdk";
import type { Command } from "commander";

import { readTextIfExists } from "../core/config/atomic-file.js";
import {
  CONFIG_FILE_NAME,
  SECRETS_FILE_NAME,
} from "../core/config/config-store.js";
import { secretReferences } from "../core/config/secret-references.js";
import type { SecretReference } from "../core/config/secret-references.js";
import {
  FileSecretStore,
  SECRETS_FILE_MODE,
} from "../core/config/secret-store.js";
import { parseConfigText } from "../core/config/validate.js";
import { daemonSocket } from "../core/daemon-socket.js";
import { AGENTS_DIR } from "../core/deployment.js";
import { errorMessage } from "../core/error-message.js";
import { createProviderModels } from "../core/models.js";
import { processRunner } from "../ops/command-runner.js";
import { isDocker, isMissing } from "../ops/paths.js";
import { createServiceManager } from "../ops/service.js";
import { processIo, resolveHome } from "./io.js";
import type { CliIo } from "./io.js";

const EXIT_OK = 0;
const EXIT_FAILURE = 1;

const MIN_NODE_MAJOR = 26;
const MIN_NODE_MINOR = 13;
const MIN_NODE_PATCH = 1;
const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}`;

const DEFAULT_DAEMON_HOST = "127.0.0.1";
const DEFAULT_DAEMON_PORT = 7420;
const LIVE_CHECK_TIMEOUT_MS = 8000;
const SOCKET_PROBE_TIMEOUT_MS = 1500;
const LIVE_MAX_TOKENS = 16;

const PERMISSION_MODULUS = 0o1000;
const OCTAL_RADIX = 8;
const OCTAL_PAD_WIDTH = 4;
const MAX_ISSUES_DISPLAYED = 3;
const JSON_INDENT = 2;

const SEMVER_PARTS = /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)/u;

/** Outcome of one `wheatley doctor` health check. */
export type DoctorCheckStatus = "pass" | "warn" | "fail";

/** Structured result of one health check. */
export interface DoctorCheckResult {
  readonly id: string;
  readonly label: string;
  readonly status: DoctorCheckStatus;
  readonly summary: string;
  readonly detail?: string;
  readonly fixHint?: string;
  readonly fixed?: boolean;
}

/** Full report emitted by `wheatley doctor --json`. */
export interface DoctorReport {
  readonly ok: boolean;
  readonly home: string;
  readonly checks: readonly DoctorCheckResult[];
  readonly summary: {
    readonly pass: number;
    readonly warn: number;
    readonly fail: number;
  };
}

/** Options of `runDoctor`. */
export interface DoctorOptions {
  readonly home: string;
  readonly agent?: string;
  readonly fix?: boolean;
  readonly offline?: boolean;
  readonly json?: boolean;
}

/** Optional host bindings for `registerDoctorCommand`, matching `runCli`'s `io` and `exit` hooks. */
export interface DoctorCommandHost {
  readonly io?: CliIo;
  readonly exit?: (code: number) => void;
  readonly homeOf?: (command: Command) => string;
}

interface DoctorCommandFlags {
  readonly agent?: string;
  readonly fix?: boolean;
  readonly offline?: boolean;
  readonly json?: boolean;
}

interface HomeOption {
  readonly home?: string;
}

type StyleFormat = Parameters<typeof styleText>[0];

const useColor = (io: CliIo): boolean => {
  const noColor = io.env.NO_COLOR;

  const disabled =
    (noColor !== undefined && noColor !== "") || io.env.TERM === "dumb";

  return io.stdoutIsTTY === true && !disabled;
};

const paint = (color: boolean, format: StyleFormat, text: string): string =>
  color ? styleText(format, text, { validateStream: false }) : text;

const formatMode = (mode: number): string =>
  mode.toString(OCTAL_RADIX).padStart(OCTAL_PAD_WIDTH, "0");

const isNodeVersionSupported = (version: string): boolean => {
  const match = SEMVER_PARTS.exec(version);

  if (match?.groups === undefined) {
    return false;
  }

  const major = Number(match.groups.major);
  const minor = Number(match.groups.minor);
  const patch = Number(match.groups.patch);

  if (major !== MIN_NODE_MAJOR) {
    return major > MIN_NODE_MAJOR;
  }

  if (minor !== MIN_NODE_MINOR) {
    return minor > MIN_NODE_MINOR;
  }

  return patch >= MIN_NODE_PATCH;
};

const checkNodeVersion = (): DoctorCheckResult => {
  const version = process.versions.node;

  if (isNodeVersionSupported(version)) {
    return {
      id: "node-version",
      label: "Node.js",
      status: "pass",
      summary: `v${version} (>= ${MIN_NODE_VERSION})`,
    };
  }

  return {
    fixHint: `Upgrade Node.js to ${MIN_NODE_VERSION} or newer (for example via fnm, nvm, or scripts/install.sh).`,
    id: "node-version",
    label: "Node.js",
    status: "fail",
    summary: `v${version} is older than required >= ${MIN_NODE_VERSION}`,
  };
};

const checkHomeAndSecretsPermissions = async (
  home: string,
  fix: boolean
): Promise<DoctorCheckResult> => {
  try {
    const homeInfo = await stat(home);

    if (!homeInfo.isDirectory()) {
      return {
        fixHint: `Remove or move ${home}, or pass --home <dir> to use another Deployment home.`,
        id: "home-permissions",
        label: "Home & secrets",
        status: "fail",
        summary: `Home path is not a directory: ${home}`,
      };
    }
  } catch (error) {
    if (error instanceof Error && isMissing(error)) {
      return {
        fixHint: "Run `wheatley onboard` to initialize your Deployment home.",
        id: "home-permissions",
        label: "Home & secrets",
        status: "fail",
        summary: `Home directory does not exist: ${home}`,
      };
    }

    return {
      id: "home-permissions",
      label: "Home & secrets",
      status: "fail",
      summary: `Cannot access home directory ${home}: ${errorMessage(error)}`,
    };
  }

  const secretsPath = path.join(home, SECRETS_FILE_NAME);

  try {
    const info = await lstat(secretsPath);

    if (info.isSymbolicLink()) {
      return {
        fixHint: `Replace the symlink at ${secretsPath} with a regular file (mode 0600).`,
        id: "home-permissions",
        label: "Home & secrets",
        status: "fail",
        summary: `${SECRETS_FILE_NAME} is a symlink (expected a regular file)`,
      };
    }

    if (!info.isFile()) {
      return {
        fixHint: `Replace ${secretsPath} with a regular file (mode 0600).`,
        id: "home-permissions",
        label: "Home & secrets",
        status: "fail",
        summary: `${SECRETS_FILE_NAME} is not a regular file`,
      };
    }

    if (process.platform === "win32") {
      return {
        id: "home-permissions",
        label: "Home & secrets",
        status: "pass",
        summary: `Home directory and ${SECRETS_FILE_NAME} present (${home})`,
      };
    }

    const mode = info.mode % PERMISSION_MODULUS;

    if (mode !== SECRETS_FILE_MODE) {
      if (fix) {
        try {
          await chmod(secretsPath, SECRETS_FILE_MODE);
        } catch (error) {
          return {
            id: "home-permissions",
            label: "Home & secrets",
            status: "fail",
            summary: `Cannot tighten ${SECRETS_FILE_NAME} permissions: ${errorMessage(error)}`,
          };
        }

        return {
          fixed: true,
          id: "home-permissions",
          label: "Home & secrets",
          status: "pass",
          summary: `Tightened ${SECRETS_FILE_NAME} permissions from ${formatMode(mode)} to 0600`,
        };
      }

      return {
        fixHint: `Run \`wheatley doctor --fix\` or \`chmod 600 ${secretsPath}\`.`,
        id: "home-permissions",
        label: "Home & secrets",
        status: "warn",
        summary: `${SECRETS_FILE_NAME} has mode ${formatMode(mode)} (expected 0600)`,
      };
    }

    return {
      id: "home-permissions",
      label: "Home & secrets",
      status: "pass",
      summary: `${home} and ${SECRETS_FILE_NAME} (0600) OK`,
    };
  } catch (error) {
    if (error instanceof Error && isMissing(error)) {
      return {
        fixHint:
          "Run `wheatley onboard` to configure credentials (ignore if all secrets come from env vars).",
        id: "home-permissions",
        label: "Home & secrets",
        status: "warn",
        summary: `Home exists (${home}), but ${SECRETS_FILE_NAME} is missing`,
      };
    }

    return {
      id: "home-permissions",
      label: "Home & secrets",
      status: "fail",
      summary: `Cannot inspect ${secretsPath}: ${errorMessage(error)}`,
    };
  }
};

interface ConfigCheckOutcome {
  readonly result: DoctorCheckResult;
  readonly config?: DeploymentConfig;
}

const checkConfig = async (
  home: string,
  agentFilter: string | undefined
): Promise<ConfigCheckOutcome> => {
  const configPath = path.join(home, CONFIG_FILE_NAME);

  let raw: string | undefined;

  try {
    raw = await readTextIfExists(configPath);
  } catch (error) {
    return {
      result: {
        fixHint: `Ensure ${home} is a readable directory containing ${CONFIG_FILE_NAME}.`,
        id: "config",
        label: "Config",
        status: "fail",
        summary: `Cannot read ${CONFIG_FILE_NAME} at ${configPath}: ${errorMessage(error)}`,
      },
    };
  }

  if (raw === undefined) {
    return {
      result: {
        fixHint: "Run `wheatley onboard` to create your configuration.",
        id: "config",
        label: "Config",
        status: "fail",
        summary: `${CONFIG_FILE_NAME} not found at ${configPath}`,
      },
    };
  }

  const parsed = parseConfigText(raw);

  if (!parsed.ok) {
    const shown = parsed.issues
      .slice(0, MAX_ISSUES_DISPLAYED)
      .map((issue) => `${issue.path}: ${issue.message}`);

    const remaining = parsed.issues.length - shown.length;
    const suffix = remaining > 0 ? `; and ${remaining} more` : "";

    return {
      result: {
        detail: `${shown.join("; ")}${suffix}`,
        fixHint: `Fix the schema errors in ${configPath} or run \`wheatley onboard\`.`,
        id: "config",
        label: "Config",
        status: "fail",
        summary: `${CONFIG_FILE_NAME} is invalid (${parsed.issues.length} issue${parsed.issues.length === 1 ? "" : "s"})`,
      },
    };
  }

  const agentNames = Object.keys(parsed.config.agents);

  if (
    agentFilter !== undefined &&
    parsed.config.agents[agentFilter] === undefined
  ) {
    return {
      config: parsed.config,
      result: {
        detail: `Available agents: ${agentNames.length > 0 ? agentNames.join(", ") : "none"}`,
        fixHint: `Pass one of the configured agent names with --agent, or add "${agentFilter}" to ${configPath}.`,
        id: "config",
        label: "Config",
        status: "fail",
        summary: `Agent "${agentFilter}" not found in ${CONFIG_FILE_NAME}`,
      },
    };
  }

  return {
    config: parsed.config,
    result: {
      id: "config",
      label: "Config",
      status: "pass",
      summary: `${CONFIG_FILE_NAME} valid (${agentNames.length} agent${agentNames.length === 1 ? "" : "s"})`,
    },
  };
};

interface SecretsCheckOutcome {
  readonly result: DoctorCheckResult;
  readonly secretStore?: FileSecretStore;
  readonly missingSecrets: readonly string[];
}

const providersUsedByAgent = (
  config: DeploymentConfig,
  agentFilter: string
): ReadonlySet<string> => {
  const agentConfig = config.agents[agentFilter];

  if (agentConfig === undefined) {
    return new Set();
  }

  const providers = new Set<string>([parseModelId(agentConfig.model).provider]);
  const consolidationModel = agentConfig.memory?.consolidation?.model;

  if (consolidationModel !== undefined) {
    providers.add(parseModelId(consolidationModel).provider);
  }

  return providers;
};

const scopedSecretReferences = (
  config: DeploymentConfig,
  agentFilter: string | undefined
): ReadonlyMap<string, readonly SecretReference[]> => {
  const all = secretReferences(config);

  if (agentFilter === undefined) {
    return all;
  }

  const agentProviders = providersUsedByAgent(config, agentFilter);
  const filtered = new Map<string, SecretReference[]>();

  for (const [name, refs] of all) {
    const matching = refs.filter(
      (ref) =>
        ref.agent === agentFilter ||
        (ref.kind === "provider" && agentProviders.has(ref.id))
    );

    if (matching.length > 0) {
      filtered.set(name, matching);
    }
  }

  return filtered;
};

const checkSecrets = async (
  home: string,
  config: DeploymentConfig | undefined,
  env: CliIo["env"],
  agentFilter: string | undefined
): Promise<SecretsCheckOutcome> => {
  if (config === undefined) {
    return {
      missingSecrets: [],
      result: {
        id: "secrets",
        label: "Secrets",
        status: "warn",
        summary: "Skipped (valid config.yaml required)",
      },
    };
  }

  if (agentFilter !== undefined && config.agents[agentFilter] === undefined) {
    return {
      missingSecrets: [],
      result: {
        id: "secrets",
        label: "Secrets",
        status: "warn",
        summary: "No matching agents to check",
      },
    };
  }

  const secretsPath = path.join(home, SECRETS_FILE_NAME);
  const references = scopedSecretReferences(config, agentFilter);

  let secretStore: FileSecretStore;

  try {
    secretStore = await FileSecretStore.open({
      env,
      file: secretsPath,
      references: () => references,
    });
  } catch (error) {
    return {
      missingSecrets: [],
      result: {
        detail: errorMessage(error),
        fixHint: `Fix YAML syntax in ${secretsPath} or re-run \`wheatley onboard\`.`,
        id: "secrets",
        label: "Secrets",
        status: "fail",
        summary: `${SECRETS_FILE_NAME} could not be parsed`,
      },
    };
  }

  const missing: string[] = [];

  for (const name of references.keys()) {
    const value = secretStore.get(name);

    if (value === undefined || value.trim() === "") {
      missing.push(name);
    }
  }

  if (missing.length > 0) {
    return {
      missingSecrets: missing,
      result: {
        fixHint: `Run \`wheatley onboard\` or set ${missing.join(", ")} in ${secretsPath} or your environment.`,
        id: "secrets",
        label: "Secrets",
        status: "fail",
        summary: `Missing ${missing.length} referenced secret${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`,
      },
      secretStore,
    };
  }

  return {
    missingSecrets: [],
    result: {
      id: "secrets",
      label: "Secrets",
      status: "pass",
      summary:
        references.size === 0
          ? "No secrets referenced in config.yaml"
          : `All ${references.size} referenced secret${references.size === 1 ? "" : "s"} present`,
    },
    secretStore,
  };
};

const targetAgentsOf = (
  config: DeploymentConfig,
  agentFilter: string | undefined
): readonly string[] => {
  if (agentFilter !== undefined) {
    return config.agents[agentFilter] === undefined ? [] : [agentFilter];
  }

  return Object.keys(config.agents);
};

type AgentDirState =
  | { readonly agent: string; readonly dir: string; readonly kind: "ok" }
  | { readonly agent: string; readonly dir: string; readonly kind: "missing" }
  | {
      readonly agent: string;
      readonly dir: string;
      readonly kind: "not-directory";
    }
  | {
      readonly agent: string;
      readonly dir: string;
      readonly error: string;
      readonly kind: "error";
    };

const inspectAgentDirectory = async (
  home: string,
  agent: string
): Promise<AgentDirState> => {
  const dir = path.join(home, AGENTS_DIR, agent);

  try {
    const info = await stat(dir);

    if (!info.isDirectory()) {
      return { agent, dir, kind: "not-directory" };
    }

    return { agent, dir, kind: "ok" };
  } catch (error) {
    if (error instanceof Error && isMissing(error)) {
      return { agent, dir, kind: "missing" };
    }

    return { agent, dir, error: errorMessage(error), kind: "error" };
  }
};

const createMissingAgentDirs = async (
  missing: readonly Extract<AgentDirState, { readonly kind: "missing" }>[]
): Promise<readonly string[]> => {
  const failures: string[] = [];

  await Promise.all(
    missing.map(async (entry) => {
      try {
        await mkdir(entry.dir, { recursive: true });
      } catch (error) {
        failures.push(`${entry.agent} (${errorMessage(error)})`);
      }
    })
  );

  return failures;
};

const checkAgentDirectories = async (
  home: string,
  config: DeploymentConfig | undefined,
  agentFilter: string | undefined,
  fix: boolean
): Promise<DoctorCheckResult> => {
  if (config === undefined) {
    return {
      id: "agent-dirs",
      label: "Agent dirs",
      status: "warn",
      summary: "Skipped (valid config.yaml required)",
    };
  }

  const agents = targetAgentsOf(config, agentFilter);

  if (agents.length === 0) {
    return {
      id: "agent-dirs",
      label: "Agent dirs",
      status: "warn",
      summary: "No matching agents to check",
    };
  }

  const checks = await Promise.all(
    agents.map(async (agent) => await inspectAgentDirectory(home, agent))
  );

  const missing = checks.filter((entry) => entry.kind === "missing");
  const notDirs = checks.filter((entry) => entry.kind === "not-directory");
  const fsErrors = checks.filter((entry) => entry.kind === "error");

  const mkdirFailures =
    fix && missing.length > 0 ? await createMissingAgentDirs(missing) : [];

  const problems: string[] = [
    ...notDirs.map(
      (entry) => `${entry.agent} (${entry.dir} is not a directory)`
    ),
    ...fsErrors.map((entry) => `${entry.agent} (${entry.error})`),
    ...mkdirFailures,
  ];

  if (problems.length > 0) {
    return {
      detail: problems.join("; "),
      fixHint: `Ensure each path under ${path.join(home, AGENTS_DIR)} is a readable directory.`,
      id: "agent-dirs",
      label: "Agent dirs",
      status: "fail",
      summary: `Invalid agent director${problems.length === 1 ? "y" : "ies"}: ${problems.join(", ")}`,
    };
  }

  if (missing.length === 0) {
    return {
      id: "agent-dirs",
      label: "Agent dirs",
      status: "pass",
      summary: `All ${agents.length} agent director${agents.length === 1 ? "y" : "ies"} present`,
    };
  }

  if (fix) {
    return {
      fixed: true,
      id: "agent-dirs",
      label: "Agent dirs",
      status: "pass",
      summary: `Created ${missing.length} missing agent director${missing.length === 1 ? "y" : "ies"}: ${missing.map((entry) => entry.agent).join(", ")}`,
    };
  }

  return {
    fixHint: "Run `wheatley doctor --fix` to create missing agent directories.",
    id: "agent-dirs",
    label: "Agent dirs",
    status: "warn",
    summary: `Missing agent director${missing.length === 1 ? "y" : "ies"}: ${missing.map((entry) => entry.agent).join(", ")}`,
  };
};

interface ModelCheckOutcome {
  readonly result: DoctorCheckResult;
  readonly resolvedModels: ReadonlyMap<string, Model<Api>>;
}

const offlineFetch: typeof globalThis.fetch = async () =>
  await Promise.reject(new Error("offline"));

const placeholderSecretReader = (
  inner: SecretReader | undefined
): SecretReader => ({
  get: (name) => {
    const value = inner?.get(name);

    return value === undefined || value.trim() === ""
      ? "__doctor_placeholder__"
      : value;
  },
});

const nonBlankSecretReader = (inner: SecretReader): SecretReader => ({
  get: (name) => {
    const value = inner.get(name);

    return value === undefined || value.trim() === "" ? undefined : value;
  },
});

const scopedProviderConfig = (
  config: DeploymentConfig,
  providerIds: ReadonlySet<string>
): DeploymentConfig => {
  if (config.provider === undefined) {
    return config;
  }

  const provider: Record<
    string,
    NonNullable<DeploymentConfig["provider"]>[string]
  > = {};

  for (const [id, entry] of Object.entries(config.provider)) {
    if (providerIds.has(id)) {
      provider[id] = entry;
    }
  }

  return { ...config, provider };
};

const checkModels = async (
  home: string,
  config: DeploymentConfig | undefined,
  secretStore: FileSecretStore | undefined,
  agentFilter: string | undefined,
  offline: boolean
): Promise<ModelCheckOutcome> => {
  if (config === undefined) {
    return {
      resolvedModels: new Map(),
      result: {
        id: "models",
        label: "Models",
        status: "warn",
        summary: "Skipped (valid config.yaml required)",
      },
    };
  }

  const agents = targetAgentsOf(config, agentFilter);

  if (agents.length === 0) {
    return {
      resolvedModels: new Map(),
      result: {
        id: "models",
        label: "Models",
        status: "warn",
        summary: "No matching agents to check",
      },
    };
  }

  try {
    const models = await createProviderModels(
      config,
      placeholderSecretReader(secretStore),
      {
        fetch: offline ? offlineFetch : undefined,
        homeDir: home,
      }
    );

    const unresolved: string[] = [];
    const resolvedByProvider = new Map<string, Model<Api>>();

    for (const agent of agents) {
      const agentConfig = config.agents[agent];

      if (agentConfig === undefined) {
        continue;
      }

      const ref = parseModelId(agentConfig.model);
      const resolved = models.getModel(ref.provider, ref.id);

      if (resolved === undefined) {
        unresolved.push(`${agent} (${agentConfig.model})`);
      } else if (!resolvedByProvider.has(ref.provider)) {
        resolvedByProvider.set(ref.provider, resolved);
      }
    }

    if (unresolved.length > 0) {
      return {
        resolvedModels: resolvedByProvider,
        result: {
          fixHint:
            "Check the provider/model ID in config.yaml or run `wheatley onboard` to select a supported model.",
          id: "models",
          label: "Models",
          status: "fail",
          summary: `Unresolved model${unresolved.length === 1 ? "" : "s"}: ${unresolved.join(", ")}`,
        },
      };
    }

    return {
      resolvedModels: resolvedByProvider,
      result: {
        id: "models",
        label: "Models",
        status: "pass",
        summary: `Resolved ${agents.length} agent model${agents.length === 1 ? "" : "s"} (${[...resolvedByProvider.keys()].join(", ")})`,
      },
    };
  } catch (error) {
    return {
      resolvedModels: new Map(),
      result: {
        detail: errorMessage(error),
        fixHint: "Check your provider configuration in config.yaml.",
        id: "models",
        label: "Models",
        status: "fail",
        summary: "Failed to build provider model registry",
      },
    };
  }
};

const isTimeoutError = (error: Error): boolean =>
  error.name === "TimeoutError" || error.name === "AbortError";

const checkLiveProviders = async (
  home: string,
  config: DeploymentConfig | undefined,
  secretStore: FileSecretStore | undefined,
  resolvedModels: ReadonlyMap<string, Model<Api>>,
  io: CliIo,
  offline: boolean
): Promise<DoctorCheckResult> => {
  if (offline) {
    return {
      id: "live-providers",
      label: "Provider API",
      status: "pass",
      summary: "Skipped (--offline)",
    };
  }

  if (
    config === undefined ||
    secretStore === undefined ||
    resolvedModels.size === 0
  ) {
    return {
      id: "live-providers",
      label: "Provider API",
      status: "warn",
      summary: "Skipped (missing valid config, credentials, or models)",
    };
  }

  let models: Awaited<ReturnType<typeof createProviderModels>>;

  try {
    models = await createProviderModels(
      scopedProviderConfig(config, new Set(resolvedModels.keys())),
      nonBlankSecretReader(secretStore),
      {
        homeDir: home,
      }
    );
  } catch (error) {
    return {
      fixHint:
        "Set missing provider secrets before running live connectivity checks.",
      id: "live-providers",
      label: "Provider API",
      status: "warn",
      summary: `Skipped (${secretStore.redact(errorMessage(error))})`,
    };
  }

  const probes = await Promise.all(
    [...resolvedModels.entries()].map(async ([providerId, model]) => {
      const started = performance.now();

      try {
        const signal = AbortSignal.any([
          io.shutdown,
          AbortSignal.timeout(LIVE_CHECK_TIMEOUT_MS),
        ]);

        const response = await models.completeSimple(
          model,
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
            maxTokens: LIVE_MAX_TOKENS,
            signal,
          }
        );

        const elapsedMs = Math.round(performance.now() - started);

        if (
          response.stopReason === "error" ||
          response.stopReason === "aborted"
        ) {
          const reason = secretStore.redact(
            response.errorMessage ?? `request ${response.stopReason}`
          );

          return { error: reason, ok: false, providerId };
        }

        return { elapsedMs, ok: true, providerId };
      } catch (error) {
        const reason =
          error instanceof Error && isTimeoutError(error)
            ? `timed out after ${LIVE_CHECK_TIMEOUT_MS}ms`
            : secretStore.redact(errorMessage(error));

        return { error: reason, ok: false, providerId };
      }
    })
  );

  const failed = probes.filter((probe) => !probe.ok);
  const succeeded = probes.filter((probe) => probe.ok);

  if (failed.length > 0) {
    const details = failed
      .map((probe) => `${probe.providerId}: ${probe.error}`)
      .join("; ");

    return {
      detail: details,
      fixHint:
        "Verify your API key, provider baseURL, and network connectivity (or pass --offline).",
      id: "live-providers",
      label: "Provider API",
      status: "fail",
      summary: `${failed.length}/${probes.length} provider check${probes.length === 1 ? "" : "s"} failed`,
    };
  }

  return {
    id: "live-providers",
    label: "Provider API",
    status: "pass",
    summary: succeeded
      .map((probe) => `${probe.providerId} (${probe.elapsedMs}ms)`)
      .join(", "),
  };
};

const probeUnixSocket = async (socketPath: string): Promise<boolean> => {
  const { promise, resolve } = Promise.withResolvers<boolean>();

  let socket: ReturnType<typeof createConnection>;

  try {
    socket = createConnection(socketPath);
  } catch {
    return false;
  }

  socket.setTimeout(SOCKET_PROBE_TIMEOUT_MS);
  socket.once("connect", () => {
    socket.destroy();
    resolve(true);
  });
  socket.once("timeout", () => {
    socket.destroy();
    resolve(false);
  });
  socket.once("error", () => {
    resolve(false);
  });

  return await promise;
};

const normalizeProbeHost = (host: string): string => {
  if (host === "0.0.0.0") {
    return "127.0.0.1";
  }

  if (host === "::") {
    return "::1";
  }

  return host;
};

const probeTcpPort = async (host: string, port: number): Promise<boolean> => {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const targetHost = normalizeProbeHost(host);

  let socket: ReturnType<typeof createConnection>;

  try {
    socket = createConnection({ host: targetHost, port });
  } catch {
    return false;
  }

  socket.setTimeout(SOCKET_PROBE_TIMEOUT_MS);
  socket.once("connect", () => {
    socket.destroy();
    resolve(true);
  });
  socket.once("timeout", () => {
    socket.destroy();
    resolve(false);
  });
  socket.once("error", () => {
    resolve(false);
  });

  return await promise;
};

const checkDaemonAndPort = async (
  home: string,
  config: DeploymentConfig | undefined,
  offline: boolean
): Promise<DoctorCheckResult> => {
  const socketPath = daemonSocket(home).path;
  const host = config?.daemon?.host ?? DEFAULT_DAEMON_HOST;
  const port = config?.daemon?.port ?? DEFAULT_DAEMON_PORT;

  if (offline) {
    const socketListening = await probeUnixSocket(socketPath);

    return {
      id: "daemon-port",
      label: "Daemon & port",
      status: "pass",
      summary: socketListening
        ? `Daemon is running (${socketPath}; TCP check skipped with --offline)`
        : `Daemon is not running on ${socketPath} (TCP check skipped with --offline)`,
    };
  }

  const [socketListening, portListening] = await Promise.all([
    probeUnixSocket(socketPath),
    probeTcpPort(host, port),
  ]);

  if (socketListening) {
    return {
      id: "daemon-port",
      label: "Daemon & port",
      status: "pass",
      summary: portListening
        ? `Daemon is running (${socketPath}, ${host}:${port})`
        : `Daemon is running on ${socketPath} (TCP ${host}:${port} not listening)`,
    };
  }

  if (portListening) {
    return {
      fixHint: `Stop the process occupying port ${port} or set daemon.port in config.yaml.`,
      id: "daemon-port",
      label: "Daemon & port",
      status: "warn",
      summary: `Port ${host}:${port} is occupied by another process (no daemon on ${socketPath})`,
    };
  }

  return {
    id: "daemon-port",
    label: "Daemon & port",
    status: "pass",
    summary: `Daemon is not running; port ${host}:${port} is free`,
  };
};

const checkServiceStatus = async (
  env: CliIo["env"]
): Promise<DoctorCheckResult> => {
  if (isDocker(env)) {
    return {
      id: "service",
      label: "Service",
      status: "pass",
      summary: "Running in Docker (managed by Docker Compose)",
    };
  }

  if (process.platform !== "darwin" && process.platform !== "linux") {
    return {
      id: "service",
      label: "Service",
      status: "pass",
      summary: `Background service check not applicable on ${process.platform}`,
    };
  }

  try {
    const manager = createServiceManager({
      env,
      platform: process.platform,
      runner: processRunner,
      uid: process.getuid?.() ?? 0,
      userHome: homedir(),
    });

    const status = await manager.status();

    if (status.state === "running") {
      return {
        id: "service",
        label: "Service",
        status: "pass",
        summary: `${status.manager} service is running (PID ${status.pid ?? "unknown"})`,
      };
    }

    if (status.state === "not_installed") {
      return {
        id: "service",
        label: "Service",
        status: "pass",
        summary: `${status.manager} service is not installed (optional)`,
      };
    }

    const fixHint =
      status.state === "failed"
        ? "Run `wheatley service restart` or inspect daemon logs."
        : "Run `wheatley service start` to start the background service.";

    return {
      fixHint,
      id: "service",
      label: "Service",
      status: "warn",
      summary: `${status.manager} service is ${status.state} (${status.unitPath})`,
    };
  } catch (error) {
    return {
      id: "service",
      label: "Service",
      status: "warn",
      summary: `Could not query service manager: ${errorMessage(error)}`,
    };
  }
};

const statusIcon = (status: DoctorCheckStatus, color: boolean): string => {
  if (status === "pass") {
    return paint(color, "green", "✓");
  }

  if (status === "warn") {
    return paint(color, "yellow", "!");
  }

  return paint(color, "red", "✗");
};

const formatReport = (report: DoctorReport, color: boolean): string => {
  const lines: string[] = [
    `${paint(color, "bold", "Wheatley Doctor")} ${paint(color, "dim", `(${report.home})`)}`,
    "",
  ];

  for (const check of report.checks) {
    const icon = statusIcon(check.status, color);
    const label = paint(color, "bold", check.label);

    const fixedTag =
      check.fixed === true ? ` ${paint(color, "green", "[fixed]")}` : "";

    lines.push(`  ${icon} ${label}: ${check.summary}${fixedTag}`);

    if (check.detail !== undefined) {
      lines.push(`    ${paint(color, "dim", check.detail)}`);
    }

    if (check.fixHint !== undefined && check.status !== "pass") {
      lines.push(`    ${paint(color, "cyan", `-> ${check.fixHint}`)}`);
    }
  }

  const parts = [
    paint(color, "green", `${report.summary.pass} passed`),
    paint(
      color,
      report.summary.warn > 0 ? "yellow" : "dim",
      `${report.summary.warn} warning${report.summary.warn === 1 ? "" : "s"}`
    ),
    paint(
      color,
      report.summary.fail > 0 ? "red" : "dim",
      `${report.summary.fail} failed`
    ),
  ];

  lines.push("", `Summary: ${parts.join(", ")}`);

  return `${lines.join("\n")}\n`;
};

const summarizeChecks = (
  checks: readonly DoctorCheckResult[]
): DoctorReport["summary"] => {
  let pass = 0;
  let warn = 0;
  let fail = 0;

  for (const check of checks) {
    if (check.status === "pass") {
      pass += 1;
    } else if (check.status === "warn") {
      warn += 1;
    } else {
      fail += 1;
    }
  }

  return { fail, pass, warn };
};

/**
 * Runs all `wheatley doctor` health checks and writes either a human-readable report or JSON to `io.stdout`.
 * Resolves `0` if no check fails (warnings are allowed) and `1` if any check fails.
 */
export const runDoctor = async (
  io: CliIo,
  options: DoctorOptions
): Promise<number> => {
  const fix = options.fix === true;
  const offline = options.offline === true;

  const nodeCheck = checkNodeVersion();
  const homeCheck = await checkHomeAndSecretsPermissions(options.home, fix);
  const configOutcome = await checkConfig(options.home, options.agent);

  const secretsOutcome = await checkSecrets(
    options.home,
    configOutcome.config,
    io.env,
    options.agent
  );

  const agentDirsCheck = await checkAgentDirectories(
    options.home,
    configOutcome.config,
    options.agent,
    fix
  );

  const modelOutcome = await checkModels(
    options.home,
    configOutcome.config,
    secretsOutcome.secretStore,
    options.agent,
    offline
  );

  const [liveCheck, daemonCheck, serviceCheck] = await Promise.all([
    checkLiveProviders(
      options.home,
      configOutcome.config,
      secretsOutcome.secretStore,
      modelOutcome.resolvedModels,
      io,
      offline
    ),
    checkDaemonAndPort(options.home, configOutcome.config, offline),
    checkServiceStatus(io.env),
  ]);

  const checks: readonly DoctorCheckResult[] = [
    nodeCheck,
    homeCheck,
    configOutcome.result,
    secretsOutcome.result,
    agentDirsCheck,
    modelOutcome.result,
    liveCheck,
    daemonCheck,
    serviceCheck,
  ];

  const summary = summarizeChecks(checks);

  const report: DoctorReport = {
    checks,
    home: options.home,
    ok: summary.fail === 0,
    summary,
  };

  if (options.json === true) {
    io.stdout(`${JSON.stringify(report, null, JSON_INDENT)}\n`);
  } else {
    io.stdout(formatReport(report, useColor(io)));
  }

  return report.ok ? EXIT_OK : EXIT_FAILURE;
};

/**
 * Registers the `wheatley doctor` subcommand on `program`.
 * Accepts an optional `host` so `main.ts` can wire `runCli`'s `io`, `exit`, and `homeOf` callbacks.
 */
export const registerDoctorCommand = (
  program: Command,
  host?: DoctorCommandHost
): void => {
  program
    .command("doctor")
    .description(
      "Check Node.js, config, secrets, models, provider API, daemon port, and service health"
    )
    .option("--agent <name>", "Check only this Agent")
    .option(
      "--fix",
      "Repair safe issues automatically (secrets.yaml permissions, missing agent directories)"
    )
    .option("--offline", "Skip network and live provider API checks")
    .option("--json", "Print machine-readable JSON output")
    .action(async (options: DoctorCommandFlags, command: Command) => {
      const io = host?.io ?? processIo();

      const home =
        host?.homeOf?.(command) ??
        resolveHome(command.optsWithGlobals<HomeOption>().home, io.env);

      const code = await runDoctor(io, {
        agent: options.agent,
        fix: options.fix,
        home,
        json: options.json,
        offline: options.offline,
      });

      if (host?.exit === undefined) {
        process.exitCode = code;
      } else {
        host.exit(code);
      }
    });
};

import { createConnection } from "node:net";
import { homedir } from "node:os";
import { styleText } from "node:util";

import {
  AgentNameSchema,
  decode,
  parseModelId,
  SecretNameSchema,
} from "@wheatley-ai/protocol";
import type { ModelRef, ProviderApi } from "@wheatley-ai/protocol";
import { render } from "ink";

import { daemonSocket } from "../../core/daemon-socket.js";
import { errorMessage } from "../../core/error-message.js";
import { processRunner } from "../../ops/command-runner.js";
import {
  createServiceManager,
  packageBinScript,
  resolveServiceSpec,
} from "../../ops/service.js";
import type { CliIo } from "../io.js";
import {
  defaultModelForProvider,
  findProvider,
  OLLAMA_DEFAULT_BASE_URL,
  secretNameForProvider,
} from "./catalog.js";
import {
  defaultProviderFromDiscovery,
  discoverEnvironment,
} from "./discover.js";
import type { EnvironmentDiscovery } from "./discover.js";
import { OnboardApp } from "./ui.js";
import type { OnboardAppOutcome, OnboardNextAction } from "./ui.js";
import { validateBaseUrl, verifyProviderModel } from "./verify.js";
import { writeOnboardingFiles } from "./writer.js";
import type { OnboardingDraft } from "./writer.js";

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const EXIT_CANCELLED = 130;
const DEFAULT_AGENT = "default";
const MIN_PORT = 1;
const MAX_PORT = 65_535;
const WHITESPACE_RE = /\s/u;

const tintText = (
  env: CliIo["env"],
  format: Parameters<typeof styleText>[0],
  text: string
): string => {
  if (
    (env.NO_COLOR !== undefined && env.NO_COLOR !== "") ||
    env.TERM === "dumb"
  ) {
    return text;
  }

  return styleText(format, text);
};

const supportsUserService = (env: CliIo["env"]): boolean =>
  env.WHEATLEY_DOCKER !== "1" &&
  (process.platform === "darwin" || process.platform === "linux");

const probeDaemonRunning = async (home: string): Promise<boolean> => {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = createConnection(daemonSocket(home));

  socket.once("connect", () => {
    socket.destroy();
    resolve(true);
  });

  socket.once("error", () => {
    resolve(false);
  });

  return await promise;
};

/** Terminal streams reused across onboarding and immediate chat handoff. */
export interface TerminalStreams {
  readonly input: NodeJS.ReadStream;
  readonly output: NodeJS.WriteStream;
}

/** Options for `runOnboard`. */
export interface OnboardOptions {
  readonly home: string;
  readonly nonInteractive?: boolean;
  readonly yes?: boolean;
  readonly flow?: "quickstart" | "advanced";
  readonly agent?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly baseUrl?: string;
  readonly daemonHost?: string;
  readonly daemonPort?: number;
  readonly skipVerify?: boolean;
  readonly reset?: boolean;
  readonly welcomeFirstRun?: boolean;
  /** Pre-claimed terminal streams (so `chat` -> `onboard` -> `chat` shares one TTY handle). */
  readonly streams?: TerminalStreams;
}

/** Outcome returned to the CLI dispatcher so it can launch chat or doctor immediately. */
export interface OnboardResult {
  readonly exitCode: number;
  readonly nextAction: OnboardNextAction;
  readonly agent: string;
  readonly streams: TerminalStreams | undefined;
}

interface OutcomeHolder {
  current: OnboardAppOutcome;
}

interface InstanceHolder {
  current: ReturnType<typeof render> | undefined;
}

type ResolvedAuth =
  | {
      readonly ok: true;
      readonly secretName: string | undefined;
      readonly apiKeyForVerify: string | undefined;
      readonly apiKeyToSave: string | undefined;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

const installUserService = async (
  homeDir: string,
  env: CliIo["env"]
): Promise<string> => {
  const manager = createServiceManager({
    env,
    platform: process.platform,
    runner: processRunner,
    uid: process.getuid?.() ?? 0,
    userHome: homedir(),
  });

  const spec = await resolveServiceSpec({
    binScript: packageBinScript(),
    env,
    execPath: process.execPath,
    homeDir,
  });

  const result = await manager.install(spec);
  const notes = result.notes.length > 0 ? ` (${result.notes.join(" ")})` : "";

  return `Installed ${manager.kind} service: ${result.unitPath}${notes}`;
};

const resolveEnvVarAuth = (io: CliIo, envVarName: string): ResolvedAuth => {
  const envVal = io.env[envVarName]?.trim();

  if (envVal === undefined || envVal === "") {
    return {
      error: `Environment variable ${envVarName} is not set or empty.`,
      ok: false,
    };
  }

  return {
    apiKeyForVerify: envVal,
    apiKeyToSave: envVal,
    ok: true,
    secretName: envVarName,
  };
};

const resolveNonInteractiveAuth = (
  io: CliIo,
  options: OnboardOptions,
  discovery: EnvironmentDiscovery,
  providerId: string
): ResolvedAuth => {
  const trimmedKey = options.apiKey?.trim();

  if (trimmedKey !== undefined && trimmedKey !== "") {
    return {
      apiKeyForVerify: trimmedKey,
      apiKeyToSave: trimmedKey,
      ok: true,
      secretName: options.apiKeyEnv ?? secretNameForProvider(providerId),
    };
  }

  if (options.apiKeyEnv !== undefined && options.apiKeyEnv !== "") {
    return resolveEnvVarAuth(io, options.apiKeyEnv);
  }

  const cred = discovery.credentials.get(providerId);

  if (cred !== undefined && cred.source !== "none") {
    const secretName =
      cred.envVar ?? cred.fileSecretName ?? secretNameForProvider(providerId);

    const fileVal = discovery.readFileSecret(secretName);

    return {
      apiKeyForVerify: cred.envValue ?? fileVal,
      apiKeyToSave:
        cred.envValue ?? (options.reset === true ? fileVal : undefined),
      ok: true,
      secretName,
    };
  }

  const provider = findProvider(providerId);

  const isKeylessCustom =
    provider === undefined && options.baseUrl !== undefined;

  const requiresApiKey =
    provider?.requiresApiKey ?? (providerId !== "ollama" && !isKeylessCustom);

  if (requiresApiKey) {
    const expectedEnv = secretNameForProvider(providerId);

    return {
      error: `Missing API key for provider "${providerId}". Set ${expectedEnv} or pass --api-key <key> (or --api-key-env <VAR>).`,
      ok: false,
    };
  }

  return {
    apiKeyForVerify: undefined,
    apiKeyToSave: undefined,
    ok: true,
    secretName: undefined,
  };
};

const failedResult = (agent: string, exitCode: number): OnboardResult => ({
  agent,
  exitCode,
  nextAction: "exit",
  streams: undefined,
});

const resolveNonInteractiveModel = (
  options: OnboardOptions,
  discovery: EnvironmentDiscovery,
  providerId: string,
  parsedAgentModel: ModelRef | undefined
): string | undefined => {
  if (options.model !== undefined) {
    return options.model;
  }

  if (
    parsedAgentModel !== undefined &&
    parsedAgentModel.provider === providerId &&
    parsedAgentModel.id !== ""
  ) {
    return parsedAgentModel.id;
  }

  if (providerId === "ollama") {
    return discovery.ollama.models[0] ?? defaultModelForProvider("ollama");
  }

  return defaultModelForProvider(providerId);
};

interface FlagValidationInput {
  readonly options: OnboardOptions;
  readonly agent: string;
  readonly providerId: string;
  readonly baseUrl: string | undefined;
  readonly modelId: string | undefined;
}

const validateDaemonFlags = (options: OnboardOptions): string | undefined => {
  if (options.daemonHost !== undefined && options.daemonHost.trim() === "") {
    return "Invalid --daemon-host. Enter a non-empty hostname or IP address.";
  }

  if (
    options.daemonPort !== undefined &&
    (!Number.isInteger(options.daemonPort) ||
      options.daemonPort < MIN_PORT ||
      options.daemonPort > MAX_PORT)
  ) {
    return `Invalid --daemon-port "${options.daemonPort}". Enter an integer between ${MIN_PORT} and ${MAX_PORT}.`;
  }

  return undefined;
};

const validateNonInteractiveFlags = ({
  agent,
  baseUrl,
  modelId,
  options,
  providerId,
}: FlagValidationInput): string | undefined => {
  if (!decode(AgentNameSchema, agent).ok) {
    return `Invalid agent name "${agent}". Use lowercase letters, digits, and hyphens.`;
  }

  if (
    providerId.trim() === "" ||
    providerId.includes("/") ||
    WHITESPACE_RE.test(providerId)
  ) {
    return `Invalid --provider "${providerId}". Provider IDs cannot be empty or contain "/" or whitespace.`;
  }

  if (providerId === "custom" && baseUrl === undefined) {
    return 'Provider "custom" requires --base-url <url> (for example http://127.0.0.1:11434/v1).';
  }

  if (
    options.apiKeyEnv !== undefined &&
    options.apiKeyEnv !== "" &&
    !decode(SecretNameSchema, options.apiKeyEnv).ok
  ) {
    return `Invalid --api-key-env "${options.apiKeyEnv}". Use uppercase letters, digits, and underscores (e.g. ANTHROPIC_API_KEY).`;
  }

  if (options.baseUrl !== undefined) {
    const urlError = validateBaseUrl(options.baseUrl);

    if (urlError !== undefined) {
      return urlError;
    }
  }

  const daemonError = validateDaemonFlags(options);

  if (daemonError !== undefined) {
    return daemonError;
  }

  if (
    modelId === undefined ||
    modelId.trim() === "" ||
    WHITESPACE_RE.test(modelId)
  ) {
    return modelId === undefined || modelId.trim() === ""
      ? "No default model is known for this provider. Pass --model <id>."
      : `Invalid model ID "${modelId}". Model IDs cannot contain whitespace.`;
  }

  return undefined;
};

const verifyNonInteractive = async (
  io: CliIo,
  params: {
    readonly api: ProviderApi | undefined;
    readonly apiKey: string | undefined;
    readonly baseUrl: string | undefined;
    readonly model: string;
    readonly provider: string;
  }
): Promise<boolean> => {
  io.stdout(`Verifying ${params.provider}/${params.model}...\n`);

  const verification = await verifyProviderModel({
    api: params.api,
    apiKey: params.apiKey,
    baseUrl: params.baseUrl,
    model: params.model,
    provider: params.provider,
    signal: io.shutdown,
  });

  if (!verification.ok) {
    io.stderr(`Verification failed: ${verification.summary}\n`);
    io.stderr(`Hint: ${verification.hint}\n`);
    io.stderr("Pass --skip-verify to write config without live testing.\n");

    return false;
  }

  io.stdout(
    `Verified ${params.provider}/${params.model} (${verification.latencyMs}ms).\n`
  );

  return true;
};

type NonInteractivePlan =
  | {
      readonly ok: true;
      readonly agent: string;
      readonly providerId: string;
      readonly modelId: string;
      readonly baseUrl: string | undefined;
      readonly api: ProviderApi | undefined;
      readonly auth: Extract<ResolvedAuth, { ok: true }>;
      readonly isReset: boolean;
    }
  | { readonly ok: false; readonly result: OnboardResult };

const resolveExistingAgentModel = (
  discovery: EnvironmentDiscovery,
  agent: string,
  isReset: boolean
): ModelRef | undefined => {
  if (isReset) {
    return undefined;
  }

  const rawModel = discovery.existing?.config?.agents[agent]?.model;

  return rawModel === undefined ? undefined : parseModelId(rawModel);
};

const resolveNonInteractiveTarget = (
  options: OnboardOptions,
  discovery: EnvironmentDiscovery,
  isReset: boolean
) => {
  const existingAgent = isReset ? undefined : discovery.existing?.primaryAgent;
  const agent = options.agent ?? existingAgent ?? DEFAULT_AGENT;
  const parsedAgentModel = resolveExistingAgentModel(discovery, agent, isReset);

  const existingAgentProvider =
    parsedAgentModel !== undefined && parsedAgentModel.provider !== ""
      ? parsedAgentModel.provider
      : undefined;

  const fallbackProvider = isReset
    ? "anthropic"
    : (existingAgentProvider ?? defaultProviderFromDiscovery(discovery));

  const providerId = options.provider ?? fallbackProvider;

  const existingBaseUrl = isReset
    ? undefined
    : discovery.existing?.config?.provider?.[providerId]?.options?.baseURL;

  const defaultBaseUrl =
    providerId === "ollama" ? OLLAMA_DEFAULT_BASE_URL : undefined;

  const baseUrl = options.baseUrl?.trim() ?? existingBaseUrl ?? defaultBaseUrl;

  return { agent, baseUrl, parsedAgentModel, providerId };
};

const resolveNonInteractivePlan = (
  io: CliIo,
  options: OnboardOptions,
  discovery: EnvironmentDiscovery
): NonInteractivePlan => {
  const isReset = options.reset === true;

  if (!isReset && discovery.existing?.valid === false) {
    io.stderr(
      `Existing config.yaml is invalid (${discovery.existing.errorSummary ?? "parse error"}). Fix it manually or pass --reset to replace it.\n`
    );

    return {
      ok: false,
      result: failedResult(options.agent ?? DEFAULT_AGENT, EXIT_FAILURE),
    };
  }

  const { agent, baseUrl, parsedAgentModel, providerId } =
    resolveNonInteractiveTarget(options, discovery, isReset);

  const modelId = resolveNonInteractiveModel(
    options,
    discovery,
    providerId,
    parsedAgentModel
  );

  const flagError = validateNonInteractiveFlags({
    agent,
    baseUrl,
    modelId,
    options,
    providerId,
  });

  if (flagError !== undefined || modelId === undefined) {
    io.stderr(`${flagError ?? "Invalid onboarding options."}\n`);

    return { ok: false, result: failedResult(agent, EXIT_USAGE) };
  }

  const auth = resolveNonInteractiveAuth(io, options, discovery, providerId);

  if (!auth.ok) {
    io.stderr(`${auth.error}\n`);

    return { ok: false, result: failedResult(agent, EXIT_FAILURE) };
  }

  const existingApi = isReset
    ? undefined
    : discovery.existing?.config?.provider?.[providerId]?.api;

  const needsOpenAiCompatApi =
    providerId === "ollama" ||
    providerId === "custom" ||
    findProvider(providerId) === undefined;

  const api: ProviderApi | undefined =
    existingApi ?? (needsOpenAiCompatApi ? "openai-completions" : undefined);

  return {
    agent,
    api,
    auth,
    baseUrl,
    isReset,
    modelId,
    ok: true,
    providerId,
  };
};

const runNonInteractive = async (
  io: CliIo,
  options: OnboardOptions,
  discovery: EnvironmentDiscovery
): Promise<OnboardResult> => {
  const plan = resolveNonInteractivePlan(io, options, discovery);

  if (!plan.ok) {
    return plan.result;
  }

  const { agent, api, auth, baseUrl, isReset, modelId, providerId } = plan;

  if (options.skipVerify !== true) {
    const ok = await verifyNonInteractive(io, {
      api,
      apiKey: auth.apiKeyForVerify,
      baseUrl,
      model: modelId,
      provider: providerId,
    });

    if (!ok) {
      return failedResult(agent, EXIT_FAILURE);
    }
  }

  const draft: OnboardingDraft = {
    agent,
    api,
    apiKeyToSave: auth.apiKeyToSave,
    baseUrl,
    channel: undefined,
    daemonHost: options.daemonHost,
    daemonPort: options.daemonPort,
    enableWebSearch: false,
    instructions: undefined,
    model: modelId,
    provider: providerId,
    reset: isReset,
    secretName: auth.secretName,
    thinking: undefined,
  };

  try {
    const written = await writeOnboardingFiles(
      options.home,
      io.env,
      discovery.existing?.config,
      draft,
      {
        existingInvalid: discovery.existing?.valid === false,
        existingRawConfig: discovery.existing?.rawConfig,
      }
    );

    const lines = [
      `Configured Wheatley agent "${agent}" (${providerId}/${modelId}).`,
      `  Config:  ${written.configFile}`,
      `  Secrets: ${written.secretsFile}${written.secretsModeOk ? " (mode 0600)" : ""}`,
      ...(written.savedSecrets.length > 0
        ? [`  Saved:   ${written.savedSecrets.join(", ")}`]
        : []),
      'Next: run "wheatley" to chat, "wheatley daemon" to run the server, or "wheatley doctor" to verify health.',
    ];

    io.stdout(`${lines.join("\n")}\n`);

    return {
      agent,
      exitCode: EXIT_OK,
      nextAction: "exit",
      streams: undefined,
    };
  } catch (error) {
    io.stderr(`Failed to write configuration: ${errorMessage(error)}\n`);

    return failedResult(agent, EXIT_FAILURE);
  }
};

/**
 * Runs `wheatley onboard` (alias `wheatley setup`): interactive TUI wizard on a TTY,
 * or deterministic flag-driven setup with `--non-interactive` / `--yes`.
 */
export const runOnboard = async (
  io: CliIo,
  options: OnboardOptions
): Promise<OnboardResult> => {
  const isNonInteractive =
    options.nonInteractive === true || options.yes === true;

  if (isNonInteractive) {
    const discovery = await discoverEnvironment(options.home, io.env, {
      skipOllamaProbe:
        options.provider !== undefined && options.provider !== "ollama",
    });

    return await runNonInteractive(io, options, discovery);
  }

  const streams = options.streams ?? io.terminal?.();

  if (streams === undefined) {
    const lines = [
      "wheatley onboard requires an interactive terminal (TTY).",
      "For headless, CI, or Docker environments, pass --non-interactive:",
      "  ANTHROPIC_API_KEY=<key> wheatley onboard --non-interactive --provider anthropic --model claude-sonnet-5-5 --api-key-env ANTHROPIC_API_KEY",
    ];

    io.stderr(`${lines.join("\n")}\n`);

    return failedResult(options.agent ?? DEFAULT_AGENT, EXIT_USAGE);
  }

  const [discovery, daemonRunning] = await Promise.all([
    discoverEnvironment(options.home, io.env),
    probeDaemonRunning(options.home),
  ]);

  const outcomeRef: OutcomeHolder = {
    current: { kind: "cancelled" },
  };

  const instanceRef: InstanceHolder = {
    current: undefined,
  };

  const instance = render(
    <OnboardApp
      daemonRunning={daemonRunning}
      discovery={discovery}
      env={io.env}
      initialAgent={options.agent}
      initialBaseUrl={options.baseUrl}
      initialDaemonHost={options.daemonHost}
      initialDaemonPort={options.daemonPort}
      initialFlow={options.flow}
      initialModel={options.model}
      initialProvider={options.provider}
      installService={
        supportsUserService(io.env)
          ? async () => await installUserService(options.home, io.env)
          : undefined
      }
      onComplete={(result) => {
        outcomeRef.current = result;

        if (result.kind === "completed" && result.nextAction === "chat") {
          instanceRef.current?.clear();
        }
      }}
      reset={options.reset}
      skipVerify={options.skipVerify}
      welcomeFirstRun={options.welcomeFirstRun}
    />,
    { exitOnCtrlC: false, stdin: streams.input, stdout: streams.output }
  );

  instanceRef.current = instance;

  const onShutdown = (): void => {
    instance.unmount();
  };

  io.shutdown.addEventListener("abort", onShutdown, { once: true });

  try {
    await instance.waitUntilExit();
  } finally {
    io.shutdown.removeEventListener("abort", onShutdown);
  }

  const outcome = outcomeRef.current;

  if (outcome.kind === "cancelled") {
    streams.output.write(
      `\n${tintText(io.env, "yellow", "Setup cancelled.")} No files were changed.\n`
    );

    return {
      agent: options.agent ?? DEFAULT_AGENT,
      exitCode: EXIT_CANCELLED,
      nextAction: "exit",
      streams,
    };
  }

  if (outcome.kind === "kept") {
    streams.output.write(
      `\n${tintText(io.env, "cyan", "◉")} Keeping your current configuration.\n`
    );

    return {
      agent: outcome.agent,
      exitCode: EXIT_OK,
      nextAction: "exit",
      streams,
    };
  }

  return {
    agent: outcome.agent,
    exitCode: EXIT_OK,
    nextAction: outcome.nextAction,
    streams,
  };
};

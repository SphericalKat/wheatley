import { homedir } from "node:os";
import { styleText } from "node:util";

import { AgentNameSchema, decode } from "@wheatley-ai/protocol";
import { render } from "ink";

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
import { verifyProviderModel } from "./verify.js";
import { writeOnboardingFiles } from "./writer.js";
import type { OnboardingDraft } from "./writer.js";

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const DEFAULT_AGENT = "default";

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

  return `Installed ${manager.kind} service: ${result.unitPath}`;
};

const resolveNonInteractiveAuth = (
  io: CliIo,
  options: OnboardOptions,
  discovery: EnvironmentDiscovery,
  providerId: string
): ResolvedAuth => {
  const provider = findProvider(providerId);
  const requiresApiKey = provider?.requiresApiKey ?? providerId !== "ollama";
  const cred = discovery.credentials.get(providerId);

  if (options.apiKey !== undefined && options.apiKey !== "") {
    return {
      apiKeyForVerify: options.apiKey,
      apiKeyToSave: options.apiKey,
      ok: true,
      secretName: options.apiKeyEnv ?? secretNameForProvider(providerId),
    };
  }

  if (options.apiKeyEnv !== undefined && options.apiKeyEnv !== "") {
    const envVal = io.env[options.apiKeyEnv]?.trim();

    if (envVal === undefined || envVal === "") {
      return {
        error: `Environment variable ${options.apiKeyEnv} is not set or empty.`,
        ok: false,
      };
    }

    return {
      apiKeyForVerify: envVal,
      apiKeyToSave: envVal,
      ok: true,
      secretName: options.apiKeyEnv,
    };
  }

  if (cred !== undefined && cred.source !== "none") {
    const secretName =
      cred.envVar ?? cred.fileSecretName ?? secretNameForProvider(providerId);

    return {
      apiKeyForVerify: cred.envValue ?? discovery.readSecret(secretName),
      apiKeyToSave: cred.envValue,
      ok: true,
      secretName,
    };
  }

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
  providerId: string
): string | undefined => {
  if (options.model !== undefined) {
    return options.model;
  }

  if (providerId === "ollama") {
    return discovery.ollama.models[0] ?? defaultModelForProvider("ollama");
  }

  return defaultModelForProvider(providerId);
};

const runNonInteractive = async (
  io: CliIo,
  options: OnboardOptions,
  discovery: EnvironmentDiscovery
): Promise<OnboardResult> => {
  const agent =
    options.agent ?? discovery.existing?.primaryAgent ?? DEFAULT_AGENT;

  if (!decode(AgentNameSchema, agent).ok) {
    io.stderr(
      `Invalid agent name "${agent}". Use lowercase letters, digits, and hyphens.\n`
    );

    return failedResult(agent, EXIT_USAGE);
  }

  const providerId =
    options.provider ?? defaultProviderFromDiscovery(discovery);

  const modelId = resolveNonInteractiveModel(options, discovery, providerId);

  if (modelId === undefined || modelId.trim() === "") {
    io.stderr(
      `No default model is known for provider "${providerId}". Pass --model <id>.\n`
    );

    return failedResult(agent, EXIT_USAGE);
  }

  const baseUrl =
    options.baseUrl ??
    (providerId === "ollama" ? OLLAMA_DEFAULT_BASE_URL : undefined);

  const auth = resolveNonInteractiveAuth(io, options, discovery, providerId);

  if (!auth.ok) {
    io.stderr(`${auth.error}\n`);

    return failedResult(agent, EXIT_FAILURE);
  }

  const api =
    providerId === "ollama" || baseUrl !== undefined
      ? ("openai-completions" as const)
      : undefined;

  if (options.skipVerify !== true) {
    io.stdout(`Verifying ${providerId}/${modelId}...\n`);

    const verification = await verifyProviderModel({
      api,
      apiKey: auth.apiKeyForVerify,
      baseUrl,
      model: modelId,
      provider: providerId,
    });

    if (!verification.ok) {
      io.stderr(`Verification failed: ${verification.summary}\n`);
      io.stderr(`Hint: ${verification.hint}\n`);
      io.stderr("Pass --skip-verify to write config without live testing.\n");

      return failedResult(agent, EXIT_FAILURE);
    }

    io.stdout(
      `Verified ${providerId}/${modelId} (${verification.latencyMs}ms).\n`
    );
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
    reset: options.reset === true,
    secretName: auth.secretName,
    thinking: undefined,
  };

  try {
    const written = await writeOnboardingFiles(
      options.home,
      io.env,
      discovery.existing?.config,
      draft
    );

    const lines = [
      `Configured Wheatley agent "${agent}" (${providerId}/${modelId}).`,
      `  Config:  ${written.configFile}`,
      `  Secrets: ${written.secretsFile} (mode 0600)`,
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
      "  wheatley onboard --non-interactive --provider anthropic --model claude-sonnet-5-5 --api-key <key>",
    ];

    io.stderr(`${lines.join("\n")}\n`);

    return failedResult(options.agent ?? DEFAULT_AGENT, EXIT_USAGE);
  }

  const discovery = await discoverEnvironment(options.home, io.env);

  const outcomeRef: OutcomeHolder = {
    current: { kind: "cancelled" },
  };

  const instanceRef: InstanceHolder = {
    current: undefined,
  };

  const instance = render(
    <OnboardApp
      discovery={discovery}
      env={io.env}
      initialFlow={options.flow}
      installService={async () =>
        await installUserService(options.home, io.env)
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

  await instance.waitUntilExit();

  const outcome = outcomeRef.current;

  if (outcome.kind === "cancelled") {
    streams.output.write(
      `\n${styleText("yellow", "Setup cancelled.")} No files were changed.\n`
    );

    return {
      agent: options.agent ?? DEFAULT_AGENT,
      exitCode: EXIT_OK,
      nextAction: "exit",
      streams,
    };
  }

  if (outcome.kind === "kept") {
    streams.output.write(
      `\n${styleText("cyan", "◉")} Keeping your current configuration.\n`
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

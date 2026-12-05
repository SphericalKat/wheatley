import { createConnection } from "node:net";

import {
  Command,
  CommanderError,
  InvalidArgumentError,
  Option,
} from "commander";

import { daemonSocket } from "../core/daemon-socket.js";
import { addOpsCommands, hostCliDeps } from "../ops/cli.js";
import type { OpsCliDeps } from "../ops/cli.js";
import { runAsk } from "./ask.js";
import { runChat } from "./chat.js";
import { runDaemon } from "./daemon.js";
import type { DaemonCommandOptions } from "./daemon.js";
import { registerDoctorCommand, runDoctor } from "./doctor.js";
import { runInit } from "./init.js";
import type { CliIo } from "./io.js";
import { nextLine, packageVersion, resolveHome } from "./io.js";
import { runOnboard } from "./onboard/run.js";
import type { OnboardResult } from "./onboard/run.js";
import type { ClientFlags } from "./session.js";
import { runStatus } from "./status.js";

/** Embedding overrides of `runCli`. */
export interface CliOverrides {
  readonly daemon?: DaemonCommandOptions["overrides"];
  /** Replaces host dependencies of `service`, `update`, and `restore`, for example a fake command runner. */
  readonly ops?: Partial<OpsCliDeps>;
}

/**
 * Resolves `true` if a daemon accepts connections on the Unix socket of `home` (see `daemonSocket`). Resolves `false`
 * if the connection fails for any reason, for example a missing socket file. It does not reject.
 */
export const isDaemonRunning = async (home: string): Promise<boolean> => {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = createConnection(daemonSocket(home).path);

  socket.once("connect", () => {
    socket.destroy();
    resolve(true);
  });
  socket.once("error", () => {
    resolve(false);
  });

  return await promise;
};

const EXIT_OK = 0;
const EXIT_USAGE = 2;

/** Commander error codes after `--help`, `--version`, or a missing command, which print help or the version. */
const OUTPUT_CODES = new Set([
  "commander.help",
  "commander.helpDisplayed",
  "commander.version",
]);

interface HomeOption {
  readonly home?: string;
}

interface ClientOptions {
  readonly agent?: string;
  readonly url?: string;
}

interface InitCommandOptions {
  readonly agent?: string;
  readonly model?: string;
  readonly provider?: string;
}

interface OnboardCommandOptions {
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
}

interface DaemonOptions {
  readonly host?: string;
  readonly port?: number;
}

const parsePort = (value: string): number => {
  const port = Number(value);

  if (!Number.isInteger(port)) {
    throw new InvalidArgumentError(`Invalid port: ${value}`);
  }

  return port;
};

const addClientOptions = (command: Command): Command =>
  command
    .option("--agent <name>", "The Agent")
    .option(
      "--url <ws-url>",
      "Connect over TCP instead of the Unix socket in the home folder"
    );

const readPrompt = async (
  io: CliIo,
  positionals: readonly string[]
): Promise<string> => {
  if (positionals.length > 0) {
    return positionals.join(" ");
  }

  const lines: string[] = [];

  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- Standard input arrives one line at a time.
    const line = await nextLine(io);

    if (line === undefined) {
      return lines.join("\n");
    }

    lines.push(line);
  }
};

const CHAT_VALUE_OPTIONS = new Set(["--home", "--agent", "--url"]);
const CHAT_OPTION_PREFIXES = ["--home=", "--agent=", "--url="];

/**
 * Routes bare `wheatley` (and `wheatley` with only chat or global options) to `chat`.
 * Leaves `--help`, `--version`, explicit subcommands, and unknown options untouched.
 */
const defaultToChat = (argv: readonly string[]): readonly string[] => {
  let expectValue = false;

  for (const arg of argv) {
    if (expectValue) {
      expectValue = false;
      continue;
    }

    if (CHAT_VALUE_OPTIONS.has(arg)) {
      expectValue = true;
      continue;
    }

    if (CHAT_OPTION_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
      continue;
    }

    return argv;
  }

  return ["chat", ...argv];
};

/**
 * Creates the command tree of one `runCli` call. Its actions pass their exit code to `exit`. Commander writes help,
 * version, and usage errors to `io` and throws a `CommanderError` in place of `process.exit()`.
 */
const createProgram = (
  io: CliIo,
  version: string,
  overrides: CliOverrides,
  exit: (code: number) => void
): Command => {
  const program = new Command("wheatley")
    .usage("[command] [options]")
    .helpOption("-h, --help", "Show this help")
    // The CLI has no `help` command. Commander adds one by default.
    .helpCommand(false)
    .version(version, "--version", "Show the Wheatley version")
    .option(
      "--home <dir>",
      "The Deployment home (default: $WHEATLEY_HOME or ~/.wheatley)"
    )
    .configureHelp({ showGlobalOptions: true })
    .configureOutput({ writeErr: io.stderr, writeOut: io.stdout })
    .showHelpAfterError()
    .exitOverride();

  const homeOf = (command: Command): string =>
    resolveHome(command.optsWithGlobals<HomeOption>().home, io.env);

  const clientOf = (command: Command, options: ClientOptions): ClientFlags => ({
    agent: options.agent,
    home: homeOf(command),
    url: options.url,
  });

  const runDoctorForHome = async (home: string): Promise<number> =>
    await runDoctor(io, { home });

  const finishOnboard = async (
    home: string,
    result: OnboardResult
  ): Promise<number> => {
    if (result.exitCode !== EXIT_OK) {
      return result.exitCode;
    }

    if (result.nextAction === "chat") {
      return await runChat(
        io,
        { agent: result.agent, home, url: undefined },
        version,
        overrides.daemon,
        {
          onDoctor: async () => await runDoctorForHome(home),
          streams: result.streams,
        }
      );
    }

    if (result.nextAction === "doctor") {
      return await runDoctorForHome(home);
    }

    return EXIT_OK;
  };

  program
    .command("onboard")
    .alias("setup")
    .description("Guided setup wizard for config.yaml, secrets, and providers")
    .option("--non-interactive", "Run without prompts using flags and env vars")
    .option("-y, --yes", "Accept defaults and run non-interactively")
    .addOption(
      new Option("--flow <mode>", "Setup speed").choices([
        "quickstart",
        "advanced",
      ])
    )
    .option("--agent <name>", "The name of the Agent")
    .option("--provider <name>", "The model provider (e.g. anthropic, openai)")
    .option("--model <id>", "The model ID")
    .option("--api-key <key>", "API key to store in secrets.yaml")
    .option("--api-key-env <var>", "Environment variable holding the API key")
    .option("--base-url <url>", "Custom OpenAI-compatible base URL")
    .option("--daemon-host <host>", "Daemon bind host")
    .option("--daemon-port <port>", "Daemon bind port", parsePort)
    .option("--skip-verify", "Skip the live provider smoke test")
    .option("--reset", "Replace existing config.yaml and secrets.yaml")
    .action(async (options: OnboardCommandOptions, command: Command) => {
      const home = homeOf(command);

      const result = await runOnboard(io, {
        agent: options.agent,
        apiKey: options.apiKey,
        apiKeyEnv: options.apiKeyEnv,
        baseUrl: options.baseUrl,
        daemonHost: options.daemonHost,
        daemonPort: options.daemonPort,
        flow: options.flow,
        home,
        model: options.model,
        nonInteractive: options.nonInteractive,
        provider: options.provider,
        reset: options.reset,
        skipVerify: options.skipVerify,
        yes: options.yes,
      });

      exit(await finishOnboard(home, result));
    });

  program
    .command("init")
    .description("Create config.yaml and secrets.yaml in the Deployment home")
    .option("--agent <name>", "The name of the first Agent")
    .option("--provider <name>", "The model provider of the first Agent")
    .option("--model <id>", "The model of the first Agent")
    .action(async (options: InitCommandOptions, command: Command) => {
      const home = homeOf(command);

      exit(
        await runInit(io, {
          agent: options.agent,
          home,
          model: options.model,
          onOnboardComplete: async (result) =>
            await finishOnboard(home, result),
          provider: options.provider,
        })
      );
    });

  program
    .command("daemon")
    .description("Run the Deployment and its Control Server in the foreground")
    .option("--host <host>", "The TCP host")
    .option("--port <port>", "The TCP port", parsePort)
    .action(async (options: DaemonOptions, command: Command) => {
      exit(
        await runDaemon(io, {
          home: homeOf(command),
          host: options.host,
          overrides: overrides.daemon,
          port: options.port,
          version,
        })
      );
    });

  addClientOptions(
    program
      .command("chat")
      .description("Chat with an Agent in its CLI Chat (default)")
  ).action(async (options: ClientOptions, command: Command) => {
    const flags = clientOf(command, options);

    exit(
      await runChat(io, flags, version, overrides.daemon, {
        onDoctor: async () => await runDoctorForHome(flags.home),
      })
    );
  });

  addClientOptions(
    program
      .command("ask")
      .description("Send one prompt to an Agent and print the reply")
      .argument(
        "[prompt...]",
        "The prompt. Without it, ask reads the prompt from standard input"
      )
  ).action(
    async (words: string[], options: ClientOptions, command: Command) => {
      const prompt = await readPrompt(io, words);

      if (prompt.trim() === "") {
        io.stderr("ask needs a prompt as arguments or on standard input.\n");
        exit(EXIT_USAGE);

        return;
      }

      exit(
        await runAsk(
          io,
          clientOf(command, options),
          prompt,
          version,
          overrides.daemon
        )
      );
    }
  );

  addClientOptions(
    program.command("status").description("Show the health of the Deployment")
  ).action(async (options: ClientOptions, command: Command) => {
    exit(await runStatus(io, clientOf(command, options), version));
  });

  registerDoctorCommand(program, { exit, homeOf, io });

  addOpsCommands(program, {
    deps: (command) => {
      const home = homeOf(command);

      return {
        ...hostCliDeps(async () => await isDaemonRunning(home)),
        homeDir: home,
        ...overrides.ops,
      };
    },
    exit,
    io: {
      err: (line) => {
        io.stderr(`${line}\n`);
      },
      out: (line) => {
        io.stdout(`${line}\n`);
      },
    },
  });

  return program;
};

/**
 * Runs one CLI command and resolves with its exit code: 0 for success, `--help`, and `--version`, 1 for a runtime
 * failure, and 2 for a usage error. `argv` excludes the program name, for example
 * `["ask", "--agent", "home", "What", "now?"]`. `--home` can come before or after the command.
 */
export const runCli = async (
  argv: readonly string[],
  io: CliIo,
  overrides: CliOverrides = {}
): Promise<number> => {
  let exitCode = EXIT_OK;

  const program = createProgram(
    io,
    await packageVersion(),
    overrides,
    (code) => {
      exitCode = code;
    }
  );

  try {
    await program.parseAsync([...defaultToChat(argv)], { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError)) {
      throw error;
    }

    return OUTPUT_CODES.has(error.code) ? EXIT_OK : EXIT_USAGE;
  }

  return exitCode;
};

import { parseModelId } from "@wheatley-ai/protocol";
import type {
  DeploymentConfig,
  ProviderApi,
  ThinkingLevel,
} from "@wheatley-ai/protocol";
import { Box, Text, useApp, useInput } from "ink";
import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";

import { errorMessage } from "../../core/error-message.js";
import {
  findProvider,
  getProviderCatalog,
  OLLAMA_DEFAULT_BASE_URL,
  secretNameForProvider,
} from "./catalog.js";
import { defaultProviderFromDiscovery } from "./discover.js";
import type { EnvironmentDiscovery } from "./discover.js";
import { AdvancedStepView } from "./steps-advanced.js";
import type { AdvancedStep } from "./steps-advanced.js";
import { validateBaseUrl, verifyProviderModel } from "./verify.js";
import type { VerifyModelResult } from "./verify.js";
import { SelectList, SpinnerLine, StepHeader, TextPrompt } from "./widgets.js";
import type { SelectOption } from "./widgets.js";
import { writeOnboardingFiles } from "./writer.js";
import type {
  ChannelDraft,
  OnboardingDraft,
  WriteOnboardingResult,
} from "./writer.js";

/** What the user chose to do after onboarding finishes. */
export type OnboardNextAction = "chat" | "doctor" | "exit";

/** Final result returned by the interactive onboarding app. */
export type OnboardAppOutcome =
  | { readonly kind: "cancelled" }
  | { readonly kind: "kept"; readonly agent: string }
  | {
      readonly kind: "completed";
      readonly agent: string;
      readonly nextAction: OnboardNextAction;
      readonly result: WriteOnboardingResult;
    };

export interface OnboardAppProps {
  readonly discovery: EnvironmentDiscovery;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly initialFlow?: "quickstart" | "advanced";
  readonly initialAgent?: string;
  readonly initialProvider?: string;
  readonly initialModel?: string;
  readonly initialBaseUrl?: string;
  readonly initialDaemonHost?: string;
  readonly initialDaemonPort?: number;
  readonly daemonRunning?: boolean;
  readonly skipVerify?: boolean;
  readonly reset?: boolean;
  readonly welcomeFirstRun?: boolean;
  readonly installService?: () => Promise<string>;
  readonly onComplete: (outcome: OnboardAppOutcome) => void;
}

type CoreStep =
  | "existing"
  | "reset-confirm"
  | "speed"
  | "provider"
  | "custom-base-url"
  | "model"
  | "custom-model"
  | "api-key-choice"
  | "api-key-input"
  | "verify"
  | "verify-failed"
  | "writing"
  | "write-error"
  | "done";

type WizardStep = CoreStep | AdvancedStep;

const DEFAULT_AGENT = "default";
const DEFAULT_DAEMON_HOST = "127.0.0.1";
const DEFAULT_DAEMON_PORT = 7420;

const isAdvancedStep = (step: WizardStep): step is AdvancedStep =>
  step.startsWith("adv-");

const initialStepOf = (
  hasExisting: boolean,
  initialReset: boolean,
  initialFlow: "quickstart" | "advanced" | undefined
): WizardStep => {
  if (hasExisting && !initialReset) {
    return "existing";
  }

  return initialFlow === undefined ? "speed" : "provider";
};

const QUICK_PROGRESS: Partial<Record<WizardStep, string>> = {
  "api-key-choice": "Step 4 of 5",
  "api-key-input": "Step 4 of 5",
  "custom-base-url": "Step 2 of 5",
  "custom-model": "Step 3 of 5",
  model: "Step 3 of 5",
  provider: "Step 2 of 5",
  speed: "Step 1 of 5",
  verify: "Step 5 of 5",
  "verify-failed": "Step 5 of 5",
};

const ADV_PROGRESS: Partial<Record<WizardStep, string>> = {
  "adv-agent": "Step 6 of 10",
  "adv-channel": "Step 9 of 10",
  "adv-daemon-host": "Step 8 of 10",
  "adv-daemon-port": "Step 8 of 10",
  "adv-discord-chats": "Step 9 of 10",
  "adv-discord-token": "Step 9 of 10",
  "adv-host-warn": "Step 8 of 10",
  "adv-instructions": "Step 7 of 10",
  "adv-port-warn": "Step 8 of 10",
  "adv-service": "Step 10 of 10",
  "adv-slack-app": "Step 9 of 10",
  "adv-slack-bot": "Step 9 of 10",
  "adv-slack-chats": "Step 9 of 10",
  "adv-telegram-chats": "Step 9 of 10",
  "adv-telegram-token": "Step 9 of 10",
  "adv-thinking": "Step 7 of 10",
  "adv-web-search": "Step 10 of 10",
  "api-key-choice": "Step 4 of 10",
  "api-key-input": "Step 4 of 10",
  "custom-base-url": "Step 2 of 10",
  "custom-model": "Step 3 of 10",
  model: "Step 3 of 10",
  provider: "Step 2 of 10",
  speed: "Step 1 of 10",
  verify: "Step 5 of 10",
  "verify-failed": "Step 5 of 10",
};

const stepProgress = (
  step: WizardStep,
  flow: "quickstart" | "advanced"
): string | undefined =>
  flow === "advanced" ? ADV_PROGRESS[step] : QUICK_PROGRESS[step];

interface BadgeInfo {
  readonly badge: string | undefined;
  readonly badgeColor: "cyan" | "green" | "yellow" | "gray";
}

const providerBadge = (
  discovery: EnvironmentDiscovery,
  providerId: string
): BadgeInfo => {
  if (providerId === "ollama") {
    if (!discovery.ollama.running) {
      return { badge: "not detected", badgeColor: "gray" };
    }

    const count = discovery.ollama.models.length;

    return {
      badge:
        count === 0
          ? "● running (no models pulled)"
          : `● running (${count} ${count === 1 ? "model" : "models"})`,
      badgeColor: count > 0 ? "green" : "yellow",
    };
  }

  const cred = discovery.credentials.get(providerId);

  if (cred?.source === "both") {
    return {
      badge: `✓ ${cred.envVar ?? "key"} (env + file)`,
      badgeColor: "green",
    };
  }

  if (cred?.source === "env") {
    return { badge: `✓ ${cred.envVar ?? "key"} in env`, badgeColor: "green" };
  }

  if (cred?.source === "file") {
    return { badge: "✓ key in secrets.yaml", badgeColor: "green" };
  }

  return { badge: undefined, badgeColor: "green" };
};

const resolveProviderApi = (
  providerId: string,
  existingConfig: DeploymentConfig | undefined,
  reset: boolean
): ProviderApi | undefined => {
  const existingApi = reset
    ? undefined
    : existingConfig?.provider?.[providerId]?.api;

  if (existingApi !== undefined) {
    return existingApi;
  }

  if (
    providerId === "ollama" ||
    providerId === "custom" ||
    findProvider(providerId) === undefined
  ) {
    return "openai-completions";
  }

  return undefined;
};

const existingModelForProvider = (
  discovery: EnvironmentDiscovery,
  agentName: string,
  providerId: string,
  reset: boolean
): string | undefined => {
  if (reset) {
    return undefined;
  }

  const existingModel = discovery.existing?.config?.agents[agentName]?.model;

  if (existingModel === undefined) {
    return undefined;
  }

  const parsed = parseModelId(existingModel);

  return parsed.provider === providerId ? parsed.id : undefined;
};

const findModelOptionIndex = (
  options: readonly SelectOption<string>[],
  candidate: string | undefined
): number =>
  candidate === undefined || candidate === ""
    ? -1
    : options.findIndex((item) => item.value === candidate);

interface VerifyStepViewProps {
  readonly provider: string;
  readonly model: string;
  readonly apiKey: string | undefined;
  readonly baseUrl: string | undefined;
  readonly api: ProviderApi | undefined;
  readonly onSuccess: (latencyMs: number) => void;
  readonly onFailure: (
    result: Extract<VerifyModelResult, { ok: false }>
  ) => void;
  readonly onSkip: () => void;
  readonly onBack?: () => void;
  readonly onCancel: () => void;
}

const VerifyStepView = ({
  provider,
  model,
  apiKey,
  baseUrl,
  api,
  onSuccess,
  onFailure,
  onSkip,
  onBack,
  onCancel,
}: VerifyStepViewProps) => {
  const settled = useRef(false);
  const controllerRef = useRef<AbortController | undefined>(undefined);

  const callbacksRef = useRef({
    onBack,
    onCancel,
    onFailure,
    onSkip,
    onSuccess,
  });

  callbacksRef.current = { onBack, onCancel, onFailure, onSkip, onSuccess };

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      settled.current = true;
      controllerRef.current?.abort();
      callbacksRef.current.onCancel();

      return;
    }

    if (key.escape && callbacksRef.current.onBack !== undefined) {
      settled.current = true;
      controllerRef.current?.abort();
      callbacksRef.current.onBack();

      return;
    }

    if (input.toLowerCase() === "s") {
      settled.current = true;
      controllerRef.current?.abort();
      callbacksRef.current.onSkip();
    }
  });

  useEffect(() => {
    settled.current = false;
    const controller = new AbortController();

    controllerRef.current = controller;

    const run = async (): Promise<void> => {
      const result = await verifyProviderModel({
        api,
        apiKey,
        baseUrl,
        model,
        provider,
        signal: controller.signal,
      });

      if (settled.current) {
        return;
      }

      settled.current = true;

      if (result.ok) {
        callbacksRef.current.onSuccess(result.latencyMs);
      } else {
        callbacksRef.current.onFailure(result);
      }
    };

    void run();

    return () => {
      settled.current = true;
      controller.abort();
    };
  }, [api, apiKey, baseUrl, model, provider]);

  return (
    <SpinnerLine
      hint="Press s to skip · Esc back · Ctrl+C cancel"
      label={`Testing ${provider}/${model}…`}
    />
  );
};

interface ExistingSummaryCardProps {
  readonly discovery: EnvironmentDiscovery;
}

const ExistingSummaryCard = ({ discovery }: ExistingSummaryCardProps) => {
  const { existing } = discovery;

  if (existing === undefined) {
    return null;
  }

  return (
    <Box
      borderColor="cyan"
      borderStyle="round"
      flexDirection="column"
      marginBottom={1}
      paddingX={1}
    >
      <Text bold>Current configuration</Text>
      <Text dimColor>Config: {existing.configFile}</Text>
      {existing.valid ? (
        <>
          <Text>
            Agent: <Text bold>{existing.primaryAgent ?? "(none)"}</Text>
            {existing.primaryModel === undefined ? null : (
              <>
                {" "}
                · Model: <Text color="magenta">{existing.primaryModel}</Text>
              </>
            )}
          </Text>
          <Text>
            Daemon:{" "}
            <Text color="cyan">
              http://{existing.daemonHost}:{existing.daemonPort}
            </Text>
            {" · "}Secrets in file: {discovery.fileSecretNames.size}
          </Text>
          {existing.frontends.length > 0 ? (
            <Text>Channels: {existing.frontends.join(", ")}</Text>
          ) : null}
          {existing.plugins.length > 0 ? (
            <Text>Plugins: {existing.plugins.join(", ")}</Text>
          ) : null}
        </>
      ) : (
        <Text color="yellow">
          Warning: existing config.yaml has errors ({existing.errorSummary})
        </Text>
      )}
      {discovery.secretsValid ? null : (
        <Text color="yellow">
          Warning: existing secrets.yaml has errors ({discovery.secretsError})
        </Text>
      )}
    </Box>
  );
};

interface ProviderStepProps {
  readonly discovery: EnvironmentDiscovery;
  readonly progress: string | undefined;
  readonly providerId: string;
  readonly onBack?: () => void;
  readonly onCancel: () => void;
  readonly onChoose: (providerId: string) => void;
}

const ProviderStep = ({
  discovery,
  progress,
  providerId,
  onBack,
  onCancel,
  onChoose,
}: ProviderStepProps) => {
  const catalog = getProviderCatalog();

  const options: SelectOption<string>[] = catalog.map((provider) => {
    const { badge, badgeColor } = providerBadge(discovery, provider.id);

    return {
      badge,
      badgeColor,
      description: provider.description,
      label: provider.name,
      value: provider.id,
    };
  });

  const initialIndex = Math.max(
    0,
    catalog.findIndex((item) => item.id === providerId)
  );

  return (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader
        stepLabel={progress}
        subtitle="Detected API keys and local Ollama servers are marked automatically."
        title="Select a model provider"
      />
      <SelectList<string>
        initialIndex={initialIndex}
        onBack={onBack}
        onCancel={onCancel}
        onSelect={onChoose}
        options={options}
      />
    </Box>
  );
};

interface ModelStepProps {
  readonly discovery: EnvironmentDiscovery;
  readonly progress: string | undefined;
  readonly providerId: string;
  readonly modelId: string;
  readonly existingModelId: string | undefined;
  readonly onBack: () => void;
  readonly onCancel: () => void;
  readonly onCustom: () => void;
  readonly onChoose: (modelId: string) => void;
}

const ModelStep = ({
  discovery,
  progress,
  providerId,
  modelId,
  existingModelId,
  onBack,
  onCancel,
  onCustom,
  onChoose,
}: ModelStepProps) => {
  const provider = findProvider(providerId);
  const modelOptions: SelectOption<string>[] = [];

  if (providerId === "ollama" && discovery.ollama.models.length > 0) {
    for (const name of discovery.ollama.models) {
      modelOptions.push({
        badge: "installed",
        badgeColor: "green",
        label: name,
        value: name,
      });
    }
  } else {
    for (const item of provider?.curatedModels ?? []) {
      modelOptions.push({
        description: item.hint,
        label: `${item.label} (${item.id})`,
        value: item.id,
      });
    }
  }

  modelOptions.push({
    description: "Type any model ID supported by this provider",
    label: "Enter a custom model ID…",
    value: "__custom__",
  });

  const selectedIndex = findModelOptionIndex(modelOptions, modelId);

  const matchedIndex =
    selectedIndex === -1
      ? findModelOptionIndex(modelOptions, existingModelId)
      : selectedIndex;

  const initialIndex = Math.max(0, matchedIndex);

  return (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader
        stepLabel={progress}
        subtitle={`Provider: ${provider?.name ?? providerId}`}
        title="Choose a model"
      />
      <SelectList<string>
        initialIndex={initialIndex}
        onBack={onBack}
        onCancel={onCancel}
        onSelect={(chosen) => {
          if (chosen === "__custom__") {
            onCustom();

            return;
          }

          onChoose(chosen);
        }}
        options={modelOptions}
      />
    </Box>
  );
};

interface ApiKeyChoiceStepProps {
  readonly discovery: EnvironmentDiscovery;
  readonly progress: string | undefined;
  readonly providerId: string;
  readonly reset: boolean;
  readonly onBack: () => void;
  readonly onCancel: () => void;
  readonly onEnterNew: () => void;
  readonly onUseKey: (
    key: string | undefined,
    secretName: string,
    saveToFile: boolean
  ) => void;
}

const ApiKeyChoiceStep = ({
  discovery,
  progress,
  providerId,
  reset,
  onBack,
  onCancel,
  onEnterNew,
  onUseKey,
}: ApiKeyChoiceStepProps) => {
  const cred = discovery.credentials.get(providerId);
  const envVar = cred?.envVar ?? secretNameForProvider(providerId);
  const fileSecret = cred?.fileSecretName ?? secretNameForProvider(providerId);

  const options: SelectOption<
    "save-env" | "env-only" | "keep-file" | "enter"
  >[] =
    cred?.envValue === undefined
      ? [
          ...(cred?.source === "file"
            ? [
                {
                  badge: "Recommended",
                  badgeColor: "green" as const,
                  description: "Reuse the key already stored in secrets.yaml",
                  label: `Keep existing ${fileSecret}`,
                  value: "keep-file" as const,
                },
              ]
            : []),
          {
            description: "Paste a different API key",
            label: "Enter a new API key",
            value: "enter",
          },
        ]
      : [
          {
            badge: "Recommended",
            badgeColor: "green",
            description:
              "Works in CLI and background daemon after shell closes",
            label: `Use ${envVar} and save to secrets.yaml`,
            value: "save-env",
          },
          {
            description: "Do not write key to secrets.yaml",
            label: `Use ${envVar} from environment only`,
            value: "env-only",
          },
          {
            description: "Paste a different API key",
            label: "Enter a new API key",
            value: "enter",
          },
        ];

  return (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader
        stepLabel={progress}
        subtitle={`Credentials detected for ${providerId}.`}
        title="Configure API key"
      />
      <SelectList<"save-env" | "env-only" | "keep-file" | "enter">
        onBack={onBack}
        onCancel={onCancel}
        onSelect={(choice) => {
          if (choice === "enter") {
            onEnterNew();
          } else if (choice === "save-env") {
            onUseKey(cred?.envValue, envVar, true);
          } else if (choice === "env-only") {
            onUseKey(cred?.envValue, envVar, false);
          } else {
            onUseKey(
              discovery.readFileSecret(fileSecret) ??
                discovery.readSecret(fileSecret),
              fileSecret,
              reset
            );
          }
        }}
        options={options}
      />
    </Box>
  );
};

interface DoneStepProps {
  readonly agentName: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly verifyLatencyMs: number | undefined;
  readonly discovery: EnvironmentDiscovery;
  readonly writeResult: WriteOnboardingResult | undefined;
  readonly channel: ChannelDraft | undefined;
  readonly enableWebSearch: boolean;
  readonly serviceMessage: string | undefined;
  readonly serviceError: string | undefined;
  readonly daemonRunning: boolean;
  readonly onFinish: (outcome: OnboardAppOutcome) => void;
  readonly onCancel: () => void;
}

const DoneStep = ({
  agentName,
  providerId,
  modelId,
  verifyLatencyMs,
  discovery,
  writeResult,
  channel,
  enableWebSearch,
  serviceMessage,
  serviceError,
  daemonRunning,
  onFinish,
  onCancel,
}: DoneStepProps) => (
  <Box flexDirection="column" paddingY={1}>
    <StepHeader
      subtitle="Your Wheatley deployment is ready."
      title="✓ Setup complete"
    />
    <Box
      borderColor="green"
      borderStyle="round"
      flexDirection="column"
      marginBottom={1}
      paddingX={1}
    >
      <Text>
        Agent: <Text bold>{agentName}</Text> · Model:{" "}
        <Text color="magenta">
          {providerId}/{modelId}
        </Text>
        {verifyLatencyMs === undefined ? null : (
          <Text color="green"> (verified · {verifyLatencyMs}ms)</Text>
        )}
      </Text>
      <Text dimColor>
        Config: {writeResult?.configFile ?? discovery.configFile}
      </Text>
      <Text dimColor>
        Secrets: {writeResult?.secretsFile ?? discovery.secretsFile}
        {writeResult?.secretsModeOk === false
          ? " (check permissions with `wheatley doctor --fix`)"
          : " (0600)"}
      </Text>
      {writeResult !== undefined && writeResult.savedSecrets.length > 0 ? (
        <Text>
          Saved secrets:{" "}
          <Text color="cyan">{writeResult.savedSecrets.join(", ")}</Text>
        </Text>
      ) : null}
      {channel === undefined ? null : (
        <Text>
          Channel: <Text color="cyan">{channel.type}</Text>
        </Text>
      )}
      {enableWebSearch ? (
        <Text>
          Plugin: <Text color="cyan">web-search</Text>
        </Text>
      ) : null}
      {serviceMessage === undefined ? null : (
        <Text color="green">{serviceMessage}</Text>
      )}
      {serviceError === undefined ? null : (
        <Text color="yellow">
          ⚠ Config saved, but service install failed: {serviceError} (retry with
          `wheatley service install`)
        </Text>
      )}
      {daemonRunning ? (
        <Text color="yellow">
          ⚠ A Wheatley daemon is already running. Restart it to load your
          updated config and secrets.
        </Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        <Text dimColor>Useful commands:</Text>
        <Text dimColor>{"  wheatley         · Start interactive chat"}</Text>
        <Text dimColor>
          {"  wheatley daemon  · Run background daemon & dashboard"}
        </Text>
        <Text dimColor>{"  wheatley doctor  · Check deployment health"}</Text>
      </Box>
    </Box>
    <Text bold>What would you like to do next?</Text>
    <SelectList<OnboardNextAction>
      onCancel={() => {
        if (writeResult === undefined) {
          onCancel();
        } else {
          onFinish({
            agent: agentName,
            kind: "completed",
            nextAction: "exit",
            result: writeResult,
          });
        }
      }}
      onSelect={(nextAction) => {
        if (writeResult === undefined) {
          onCancel();

          return;
        }

        onFinish({
          agent: agentName,
          kind: "completed",
          nextAction,
          result: writeResult,
        });
      }}
      options={[
        {
          badge: "Recommended",
          badgeColor: "green",
          description: "Jump straight into interactive chat",
          label: "Start chatting now",
          value: "chat",
        },
        {
          description: "Run health and configuration checks",
          label: "Run health check (doctor)",
          value: "doctor",
        },
        {
          description: "Return to your terminal",
          label: "Exit to shell",
          value: "exit",
        },
      ]}
    />
  </Box>
);

const validateHttpUrl = (value: string): string | undefined =>
  validateBaseUrl(value);

interface CoreStepViewProps {
  readonly step: CoreStep;
  readonly progress: string | undefined;
  readonly discovery: EnvironmentDiscovery;
  readonly initialFlow: "quickstart" | "advanced" | undefined;
  readonly initialProvider: string | undefined;
  readonly initialBaseUrl: string | undefined;
  readonly welcomeFirstRun: boolean;
  readonly existingAgentName: string;
  readonly canGoBack: boolean;
  readonly providerId: string;
  readonly baseUrl: string | undefined;
  readonly modelId: string;
  readonly secretName: string | undefined;
  readonly apiKeyValue: string | undefined;
  readonly verifyError: Extract<VerifyModelResult, { ok: false }> | undefined;
  readonly verifyLatencyMs: number | undefined;
  readonly writeError: string | undefined;
  readonly writeResult: WriteOnboardingResult | undefined;
  readonly agentName: string;
  readonly channel: ChannelDraft | undefined;
  readonly enableWebSearch: boolean;
  readonly reset: boolean;
  readonly serviceMessage: string | undefined;
  readonly serviceError: string | undefined;
  readonly daemonRunning: boolean;
  readonly onReset: (value: boolean) => void;
  readonly onFlow: (value: "quickstart" | "advanced") => void;
  readonly onProvider: (value: string) => void;
  readonly onBaseUrl: (value: string | undefined) => void;
  readonly onVerifyError: (
    value: Extract<VerifyModelResult, { ok: false }> | undefined
  ) => void;
  readonly onVerifyLatency: (value: number | undefined) => void;
  readonly onStep: (step: WizardStep) => void;
  readonly onGoTo: (step: WizardStep) => void;
  readonly onBack: () => void;
  readonly onCancel: () => void;
  readonly onFinish: (outcome: OnboardAppOutcome) => void;
  readonly onProceedFromModel: (modelId: string) => void;
  readonly onProceedToVerifyOrNext: (
    key: string | undefined,
    secretName: string | undefined,
    saveToFile: boolean
  ) => void;
  readonly afterVerifyStep: () => WizardStep;
}

const CORE_STEP_RENDERERS: Readonly<
  Record<CoreStep, (props: CoreStepViewProps) => ReactElement>
> = {
  "api-key-choice": (props) => (
    <ApiKeyChoiceStep
      discovery={props.discovery}
      onBack={props.onBack}
      onCancel={props.onCancel}
      onEnterNew={() => {
        props.onGoTo("api-key-input");
      }}
      onUseKey={props.onProceedToVerifyOrNext}
      progress={props.progress}
      providerId={props.providerId}
      reset={props.reset}
    />
  ),
  "api-key-input": (props) => {
    const provider = findProvider(props.providerId);

    const targetSecret =
      props.secretName ?? secretNameForProvider(props.providerId);

    const optional = provider?.requiresApiKey === false;

    return (
      <Box flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle={`Stored securely in ${props.discovery.secretsFile} (mode 0600).`}
          title={`Enter API key (${targetSecret})`}
        />
        <TextPrompt
          hint={
            optional
              ? "Leave empty if this endpoint does not require an API key."
              : "Input is masked as you type or paste."
          }
          label="API key"
          masked
          onBack={props.onBack}
          onCancel={props.onCancel}
          onSubmit={(value) => {
            const trimmed = value.trim();

            if (trimmed === "" && optional) {
              props.onProceedToVerifyOrNext(undefined, undefined, false);
            } else {
              props.onProceedToVerifyOrNext(trimmed, targetSecret, true);
            }
          }}
          placeholder={optional ? "(optional)" : "sk-..."}
          validate={(value) =>
            !optional && value.trim() === ""
              ? "API key cannot be empty."
              : undefined
          }
        />
      </Box>
    );
  },
  "custom-base-url": (props) => (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader
        stepLabel={props.progress}
        subtitle="Enter the OpenAI-compatible API base URL (for example http://127.0.0.1:8000/v1)."
        title="Custom provider base URL"
      />
      <TextPrompt
        initialValue={props.baseUrl ?? ""}
        label="Base URL"
        onBack={props.onBack}
        onCancel={props.onCancel}
        onSubmit={(value) => {
          props.onBaseUrl(value.trim());
          props.onGoTo("custom-model");
        }}
        placeholder="https://api.example.com/v1"
        validate={validateHttpUrl}
      />
    </Box>
  ),
  "custom-model": (props) => (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader
        stepLabel={props.progress}
        subtitle={`Provider: ${props.providerId}`}
        title="Enter model ID"
      />
      <TextPrompt
        initialValue={props.modelId}
        label="Model ID"
        onBack={props.onBack}
        onCancel={props.onCancel}
        onSubmit={(value) => {
          props.onProceedFromModel(value.trim());
        }}
        placeholder="e.g. llama3.2 or my-fine-tune"
        validate={(value) =>
          value.trim() === "" || /\s/u.test(value.trim())
            ? "Model ID cannot be empty or contain spaces."
            : undefined
        }
      />
    </Box>
  ),
  done: (props) => (
    <DoneStep
      agentName={props.agentName}
      channel={props.channel}
      daemonRunning={props.daemonRunning}
      discovery={props.discovery}
      enableWebSearch={props.enableWebSearch}
      modelId={props.modelId}
      onCancel={props.onCancel}
      onFinish={props.onFinish}
      providerId={props.providerId}
      serviceError={props.serviceError}
      serviceMessage={props.serviceMessage}
      verifyLatencyMs={props.verifyLatencyMs}
      writeResult={props.writeResult}
    />
  ),
  existing: (props) => {
    const canModify = props.discovery.existing?.valid === true;

    const options: SelectOption<"modify" | "keep" | "reset">[] = [
      ...(canModify
        ? [
            {
              description:
                "Update provider, model, or options while keeping other settings",
              label: "Modify settings",
              value: "modify" as const,
            },
          ]
        : []),
      {
        description: "Leave config.yaml and secrets.yaml untouched",
        label: "Keep current config",
        value: "keep",
      },
      {
        description: "Replace config.yaml and secrets.yaml with a clean setup",
        label: "Reset and start fresh",
        value: "reset",
      },
    ];

    return (
      <Box flexDirection="column" paddingY={1}>
        <StepHeader
          subtitle="An existing Wheatley configuration was detected."
          title="Welcome back to Wheatley"
        />
        <ExistingSummaryCard discovery={props.discovery} />
        <SelectList<"modify" | "keep" | "reset">
          onCancel={props.onCancel}
          onSelect={(choice) => {
            if (choice === "keep") {
              props.onFinish({
                agent: props.existingAgentName,
                kind: "kept",
              });
            } else if (choice === "reset") {
              props.onGoTo("reset-confirm");
            } else {
              props.onReset(false);
              props.onGoTo(
                props.initialFlow === undefined ? "speed" : "provider"
              );
            }
          }}
          options={options}
        />
      </Box>
    );
  },
  model: (props) => (
    <ModelStep
      discovery={props.discovery}
      existingModelId={existingModelForProvider(
        props.discovery,
        props.agentName,
        props.providerId,
        props.reset
      )}
      modelId={props.modelId}
      onBack={props.onBack}
      onCancel={props.onCancel}
      onChoose={props.onProceedFromModel}
      onCustom={() => {
        props.onGoTo("custom-model");
      }}
      progress={props.progress}
      providerId={props.providerId}
    />
  ),
  provider: (props) => (
    <ProviderStep
      discovery={props.discovery}
      onBack={props.canGoBack ? props.onBack : undefined}
      onCancel={props.onCancel}
      onChoose={(chosen) => {
        props.onProvider(chosen);
        props.onVerifyError(undefined);

        const existingBaseUrl = props.reset
          ? undefined
          : props.discovery.existing?.config?.provider?.[chosen]?.options
              ?.baseURL;

        if (chosen === "custom") {
          props.onBaseUrl(props.initialBaseUrl ?? existingBaseUrl);
          props.onGoTo("custom-base-url");
        } else {
          const preservedBaseUrl =
            chosen === props.initialProvider ? props.initialBaseUrl : undefined;

          props.onBaseUrl(
            preservedBaseUrl ??
              existingBaseUrl ??
              (chosen === "ollama" ? OLLAMA_DEFAULT_BASE_URL : undefined)
          );
          props.onGoTo("model");
        }
      }}
      progress={props.progress}
      providerId={props.providerId}
    />
  ),
  "reset-confirm": (props) => (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader
        subtitle="This will replace your existing config.yaml and secrets.yaml."
        title="Confirm reset"
      />
      <SelectList<"confirm" | "back">
        onBack={props.onBack}
        onCancel={props.onCancel}
        onSelect={(choice) => {
          if (choice === "back") {
            props.onBack();
          } else {
            props.onReset(true);
            props.onGoTo(
              props.initialFlow === undefined ? "speed" : "provider"
            );
          }
        }}
        options={[
          {
            description: "Return without changing anything",
            label: "No, go back",
            value: "back",
          },
          {
            badge: "destructive",
            badgeColor: "yellow",
            label: "Yes, reset and start fresh",
            value: "confirm",
          },
        ]}
      />
    </Box>
  ),
  speed: (props) => (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader
        stepLabel={props.progress}
        subtitle={
          props.welcomeFirstRun
            ? "Welcome! Let's get your first Agent up and running."
            : "Choose how much you want to configure right now."
        }
        title="Choose setup mode"
      />
      <SelectList<"quickstart" | "advanced">
        onBack={props.canGoBack ? props.onBack : undefined}
        onCancel={props.onCancel}
        onSelect={(choice) => {
          props.onFlow(choice);
          props.onGoTo("provider");
        }}
        options={[
          {
            badge: "Recommended",
            badgeColor: "green",
            description: "Auto-detect keys, pick a model, verify, and chat",
            label: "QuickStart",
            value: "quickstart",
          },
          {
            description:
              "Agent name, thinking, daemon port, channels, plugins, service",
            label: "Advanced Setup",
            value: "advanced",
          },
        ]}
      />
    </Box>
  ),
  verify: (props) => (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader
        stepLabel={props.progress}
        subtitle="Sending a minimal test completion to verify your setup."
        title="Verifying connection"
      />
      <VerifyStepView
        api={resolveProviderApi(
          props.providerId,
          props.discovery.existing?.config,
          props.reset
        )}
        apiKey={props.apiKeyValue}
        baseUrl={props.baseUrl}
        model={props.modelId}
        onBack={props.canGoBack ? props.onBack : undefined}
        onCancel={props.onCancel}
        onFailure={(result) => {
          props.onVerifyError(result);
          props.onStep("verify-failed");
        }}
        onSkip={() => {
          props.onVerifyLatency(undefined);
          props.onStep(props.afterVerifyStep());
        }}
        onSuccess={(latencyMs) => {
          props.onVerifyLatency(latencyMs);
          props.onVerifyError(undefined);
          props.onStep(props.afterVerifyStep());
        }}
        provider={props.providerId}
      />
    </Box>
  ),
  "verify-failed": (props) => (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader
        stepLabel={props.progress}
        subtitle="The live test did not succeed. Nothing has been written to disk yet."
        title="Verification failed"
      />
      <Box
        borderColor="red"
        borderStyle="round"
        flexDirection="column"
        marginBottom={1}
        paddingX={1}
      >
        <Text color="red">
          ✗ {props.verifyError?.summary ?? "Connection failed."}
        </Text>
        {props.verifyError?.hint === undefined ? null : (
          <Text dimColor>{props.verifyError.hint}</Text>
        )}
      </Box>
      <SelectList<"reenter" | "switch" | "save" | "cancel">
        onBack={props.onBack}
        onCancel={props.onCancel}
        onSelect={(choice) => {
          if (choice === "reenter") {
            props.onGoTo("api-key-input");
          } else if (choice === "switch") {
            props.onGoTo("provider");
          } else if (choice === "save") {
            props.onGoTo(props.afterVerifyStep());
          } else {
            props.onCancel();
          }
        }}
        options={[
          {
            description: "Paste or type the API key again",
            label: "Re-enter API key",
            value: "reenter",
          },
          {
            description: "Choose a different provider or model",
            label: "Switch provider or model",
            value: "switch",
          },
          {
            description:
              props.afterVerifyStep() === "writing"
                ? "Write config anyway and troubleshoot later"
                : "Proceed to advanced options and troubleshoot later",
            label:
              props.afterVerifyStep() === "writing"
                ? "Save anyway"
                : "Continue anyway",
            value: "save",
          },
          {
            description: "Exit without writing any files",
            label: "Cancel",
            value: "cancel",
          },
        ]}
      />
    </Box>
  ),
  "write-error": (props) => (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader title="Could not save configuration" />
      <Box borderColor="red" borderStyle="round" marginBottom={1} paddingX={1}>
        <Text color="red">✗ {props.writeError ?? "Unknown write error."}</Text>
      </Box>
      <SelectList<"retry" | "cancel">
        onCancel={props.onCancel}
        onSelect={(choice) => {
          if (choice === "retry") {
            props.onStep("writing");
          } else {
            props.onCancel();
          }
        }}
        options={[
          { label: "Retry saving", value: "retry" },
          { label: "Exit", value: "cancel" },
        ]}
      />
    </Box>
  ),
  writing: () => (
    <Box flexDirection="column" paddingY={1}>
      <StepHeader title="Applying configuration" />
      <SpinnerLine label="Validating and writing config.yaml and secrets.yaml…" />
    </Box>
  ),
};

const CoreStepView = (props: CoreStepViewProps) =>
  CORE_STEP_RENDERERS[props.step](props);

const computeInitialDefaults = (props: {
  readonly discovery: EnvironmentDiscovery;
  readonly initialReset: boolean;
  readonly initialAgent?: string;
  readonly initialBaseUrl?: string;
  readonly initialDaemonHost?: string;
  readonly initialDaemonPort?: number;
}) => {
  const existingAgentName =
    props.discovery.existing?.primaryAgent ?? DEFAULT_AGENT;

  const targetAgentName = props.initialAgent ?? existingAgentName;

  const existingAgentCfg = props.initialReset
    ? undefined
    : props.discovery.existing?.config?.agents[targetAgentName];

  return {
    agentName:
      props.initialAgent ??
      (props.initialReset ? DEFAULT_AGENT : existingAgentName),
    baseUrl: props.initialBaseUrl,
    daemonHost:
      props.initialDaemonHost ??
      (props.initialReset
        ? DEFAULT_DAEMON_HOST
        : (props.discovery.existing?.daemonHost ?? DEFAULT_DAEMON_HOST)),
    daemonPort:
      props.initialDaemonPort ??
      (props.initialReset
        ? DEFAULT_DAEMON_PORT
        : (props.discovery.existing?.daemonPort ?? DEFAULT_DAEMON_PORT)),
    existingAgentName,
    instructions: existingAgentCfg?.instructions ?? "",
    thinking: existingAgentCfg?.thinking,
  };
};

/** Interactive Ink onboarding wizard for `wheatley onboard`. */
export const OnboardApp = ({
  discovery,
  env,
  initialFlow,
  initialAgent,
  initialProvider,
  initialModel,
  initialBaseUrl,
  initialDaemonHost,
  initialDaemonPort,
  daemonRunning = false,
  skipVerify = false,
  reset: initialReset = false,
  welcomeFirstRun = false,
  installService,
  onComplete,
}: OnboardAppProps) => {
  const { exit } = useApp();

  const defaults = computeInitialDefaults({
    discovery,
    initialAgent,
    initialBaseUrl,
    initialDaemonHost,
    initialDaemonPort,
    initialReset,
  });

  const [step, setStep] = useState<WizardStep>(() =>
    initialStepOf(discovery.existing !== undefined, initialReset, initialFlow)
  );

  const [history, setHistory] = useState<readonly WizardStep[]>([]);

  const [flow, setFlow] = useState<"quickstart" | "advanced">(
    initialFlow ?? "quickstart"
  );

  const [reset, setReset] = useState(initialReset);

  const [providerId, setProviderId] = useState(
    () => initialProvider ?? defaultProviderFromDiscovery(discovery)
  );

  const [baseUrl, setBaseUrl] = useState<string | undefined>(initialBaseUrl);
  const [modelId, setModelId] = useState<string>(initialModel ?? "");
  const [secretName, setSecretName] = useState<string | undefined>();
  const [apiKeyValue, setApiKeyValue] = useState<string | undefined>();
  const [saveApiKey, setSaveApiKey] = useState(true);

  const [verifyError, setVerifyError] = useState<
    Extract<VerifyModelResult, { ok: false }> | undefined
  >();

  const [verifyLatencyMs, setVerifyLatencyMs] = useState<number | undefined>();

  const { existingAgentName } = defaults;
  const [agentName, setAgentName] = useState(defaults.agentName);

  const [thinking, setThinking] = useState<ThinkingLevel | undefined>(
    defaults.thinking
  );

  const [instructions, setInstructions] = useState<string>(
    defaults.instructions
  );

  const [daemonHost, setDaemonHost] = useState(defaults.daemonHost);
  const [daemonPort, setDaemonPort] = useState(defaults.daemonPort);

  const [channel, setChannel] = useState<ChannelDraft | undefined>();
  const [enableWebSearch, setEnableWebSearch] = useState(false);
  const [shouldInstallService, setShouldInstallService] = useState(false);
  const [serviceMessage, setServiceMessage] = useState<string | undefined>();
  const [serviceError, setServiceError] = useState<string | undefined>();

  const [writeResult, setWriteResult] = useState<
    WriteOnboardingResult | undefined
  >();

  const [writeError, setWriteError] = useState<string | undefined>();

  const handleReset = (nextReset: boolean): void => {
    setReset(nextReset);

    const nextDefaults = computeInitialDefaults({
      discovery,
      initialAgent,
      initialBaseUrl,
      initialDaemonHost,
      initialDaemonPort,
      initialReset: nextReset,
    });

    setAgentName(nextDefaults.agentName);
    setThinking(nextDefaults.thinking);
    setInstructions(nextDefaults.instructions);
    setDaemonHost(nextDefaults.daemonHost);
    setDaemonPort(nextDefaults.daemonPort);
    setBaseUrl(nextDefaults.baseUrl);

    if (nextReset) {
      setChannel(undefined);
      setEnableWebSearch(false);
      setShouldInstallService(false);
    }
  };

  const finish = (outcome: OnboardAppOutcome): void => {
    onComplete(outcome);
    exit();
  };

  const handleCancel = (): void => {
    finish({ kind: "cancelled" });
  };

  const goTo = (next: WizardStep): void => {
    setHistory((prev) => [...prev, step]);
    setStep(next);
  };

  const goBack = (): void => {
    const previous = history.at(-1);

    if (previous === undefined) {
      return;
    }

    setHistory((prev) => prev.slice(0, -1));
    setStep(previous);
  };

  const canGoBack = history.length > 0;

  const afterVerifyStep = (): WizardStep =>
    flow === "advanced" ? "adv-agent" : "writing";

  const proceedToVerifyOrNext = (
    nextKey: string | undefined,
    nextSecretName: string | undefined,
    nextSaveKey: boolean
  ): void => {
    setApiKeyValue(nextKey);
    setSecretName(nextSecretName);
    setSaveApiKey(nextSaveKey);
    goTo(skipVerify ? afterVerifyStep() : "verify");
  };

  const proceedFromModel = (chosenModel: string): void => {
    setModelId(chosenModel);

    if (providerId === "ollama") {
      proceedToVerifyOrNext(undefined, undefined, false);

      return;
    }

    const cred = discovery.credentials.get(providerId);

    setSecretName(secretNameForProvider(providerId));
    goTo(
      cred !== undefined && cred.source !== "none"
        ? "api-key-choice"
        : "api-key-input"
    );
  };

  useEffect(() => {
    let cancelled = false;

    if (step !== "writing") {
      return () => {
        cancelled = true;
      };
    }

    const isAdvanced = flow === "advanced";

    const draft: OnboardingDraft = {
      agent: agentName,
      api: resolveProviderApi(providerId, discovery.existing?.config, reset),
      apiKeyToSave: saveApiKey ? apiKeyValue : undefined,
      baseUrl,
      channel: isAdvanced ? channel : undefined,
      daemonHost: isAdvanced ? daemonHost : initialDaemonHost,
      daemonPort: isAdvanced ? daemonPort : initialDaemonPort,
      enableWebSearch: isAdvanced && enableWebSearch,
      instructions: isAdvanced ? instructions : undefined,
      model: modelId,
      provider: providerId,
      reset,
      secretName,
      thinking: isAdvanced ? thinking : undefined,
    };

    const run = async (): Promise<void> => {
      let result: WriteOnboardingResult;

      try {
        result = await writeOnboardingFiles(
          discovery.home,
          env,
          discovery.existing?.config,
          draft,
          {
            existingInvalid: discovery.existing?.valid === false,
            existingRawConfig: discovery.existing?.rawConfig,
          }
        );
      } catch (error) {
        if (!cancelled) {
          setWriteError(errorMessage(error));
          setStep("write-error");
        }

        return;
      }

      let installedNote: string | undefined;
      let installErr: string | undefined;

      if (isAdvanced && shouldInstallService && installService !== undefined) {
        try {
          installedNote = await installService();
        } catch (error) {
          installErr = errorMessage(error);
        }
      }

      if (!cancelled) {
        setServiceMessage(installedNote);
        setServiceError(installErr);
        setWriteResult(result);
        setStep("done");
      }
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [
    agentName,
    apiKeyValue,
    baseUrl,
    channel,
    daemonHost,
    daemonPort,
    discovery.existing?.config,
    discovery.existing?.rawConfig,
    discovery.existing?.valid,
    discovery.home,
    enableWebSearch,
    env,
    flow,
    initialDaemonHost,
    initialDaemonPort,
    installService,
    instructions,
    modelId,
    providerId,
    reset,
    saveApiKey,
    secretName,
    shouldInstallService,
    step,
    thinking,
  ]);

  const progress = stepProgress(step, flow);

  if (isAdvancedStep(step)) {
    return (
      <AdvancedStepView
        agentName={agentName}
        channel={channel}
        daemonHost={daemonHost}
        daemonPort={daemonPort}
        hasServiceInstaller={installService !== undefined}
        instructions={instructions}
        modelId={modelId}
        onAgentName={setAgentName}
        onBack={goBack}
        onCancel={handleCancel}
        onChannel={setChannel}
        onDaemonHost={setDaemonHost}
        onDaemonPort={setDaemonPort}
        onGoTo={goTo}
        onInstallService={setShouldInstallService}
        onInstructions={setInstructions}
        onStep={setStep}
        onThinking={setThinking}
        onWebSearch={setEnableWebSearch}
        progress={progress}
        providerId={providerId}
        step={step}
        thinking={thinking}
        verifyLatencyMs={verifyLatencyMs}
      />
    );
  }

  return (
    <CoreStepView
      key={step}
      afterVerifyStep={afterVerifyStep}
      agentName={agentName}
      apiKeyValue={apiKeyValue}
      baseUrl={baseUrl}
      canGoBack={canGoBack}
      channel={flow === "advanced" ? channel : undefined}
      daemonRunning={daemonRunning}
      discovery={discovery}
      enableWebSearch={flow === "advanced" && enableWebSearch}
      existingAgentName={existingAgentName}
      initialBaseUrl={initialBaseUrl}
      initialFlow={initialFlow}
      initialProvider={initialProvider}
      modelId={modelId}
      onBack={goBack}
      onBaseUrl={setBaseUrl}
      onCancel={handleCancel}
      onFinish={finish}
      onFlow={setFlow}
      onGoTo={goTo}
      onProceedFromModel={proceedFromModel}
      onProceedToVerifyOrNext={proceedToVerifyOrNext}
      onProvider={setProviderId}
      onReset={handleReset}
      onStep={setStep}
      onVerifyError={setVerifyError}
      onVerifyLatency={setVerifyLatencyMs}
      progress={progress}
      providerId={providerId}
      reset={reset}
      secretName={secretName}
      serviceError={serviceError}
      serviceMessage={serviceMessage}
      step={step}
      verifyError={verifyError}
      verifyLatencyMs={verifyLatencyMs}
      welcomeFirstRun={welcomeFirstRun}
      writeError={writeError}
      writeResult={writeResult}
    />
  );
};

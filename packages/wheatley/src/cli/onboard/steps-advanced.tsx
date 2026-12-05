import { AgentNameSchema, decode } from "@wheatley-ai/protocol";
import type { ThinkingLevel } from "@wheatley-ai/protocol";
import { Box, Text } from "ink";
import { useRef, useState } from "react";

import { isLoopbackHost } from "../../core/server/control-server.js";
import { checkPortAvailable } from "./discover.js";
import { SelectList, SpinnerLine, StepHeader, TextPrompt } from "./widgets.js";
import type { SelectOption } from "./widgets.js";
import type { ChannelDraft } from "./writer.js";

const MIN_PORT = 1;
const MAX_PORT = 65_535;
const DISCORD_SNOWFLAKE = /^[0-9]{1,25}$/u;
const TELEGRAM_CHAT_ID = /^-?\d+(?::topic:\d+)?$/u;

export type AdvancedStep =
  | "adv-agent"
  | "adv-thinking"
  | "adv-instructions"
  | "adv-daemon-host"
  | "adv-host-warn"
  | "adv-daemon-port"
  | "adv-port-warn"
  | "adv-channel"
  | "adv-telegram-token"
  | "adv-telegram-chats"
  | "adv-slack-bot"
  | "adv-slack-app"
  | "adv-slack-chats"
  | "adv-discord-token"
  | "adv-discord-chats"
  | "adv-web-search"
  | "adv-service";

export interface AdvancedStepProps {
  readonly step: AdvancedStep;
  readonly progress: string | undefined;
  readonly providerId: string;
  readonly modelId: string;
  readonly verifyLatencyMs: number | undefined;
  readonly agentName: string;
  readonly thinking: ThinkingLevel | undefined;
  readonly instructions: string;
  readonly daemonHost: string;
  readonly daemonPort: number;
  readonly channel: ChannelDraft | undefined;
  readonly hasServiceInstaller: boolean;
  readonly onAgentName: (value: string) => void;
  readonly onThinking: (value: ThinkingLevel) => void;
  readonly onInstructions: (value: string) => void;
  readonly onDaemonHost: (value: string) => void;
  readonly onDaemonPort: (value: number) => void;
  readonly onChannel: (value: ChannelDraft | undefined) => void;
  readonly onWebSearch: (enabled: boolean) => void;
  readonly onInstallService: (enabled: boolean) => void;
  readonly onStep: (next: AdvancedStep | "writing") => void;
  readonly onGoTo: (next: AdvancedStep | "writing") => void;
  readonly onBack: () => void;
  readonly onCancel: () => void;
}

const parseCsvList = (raw: string): string[] => [
  ...new Set(
    raw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "")
  ),
];

const validateTelegramIds = (value: string): string | undefined => {
  const list = parseCsvList(value);

  if (list.length === 0) {
    return "Enter at least one chat ID.";
  }

  if (list.some((item) => !TELEGRAM_CHAT_ID.test(item))) {
    return "Telegram chat IDs must be numeric (for example 123456789 or -1001234567890:topic:42).";
  }

  return undefined;
};

const validateDiscordIds = (value: string): string | undefined => {
  const list = parseCsvList(value);

  if (list.length === 0) {
    return "Enter at least one Discord channel ID.";
  }

  if (list.some((item) => !DISCORD_SNOWFLAKE.test(item))) {
    return "Discord IDs must contain digits only.";
  }

  return undefined;
};

interface ChannelInputs {
  readonly telegramToken: string;
  readonly telegramChats: string;
  readonly slackBotToken: string;
  readonly slackAppToken: string;
  readonly slackChats: string;
  readonly discordToken: string;
  readonly discordChats: string;
}

const initialChannelInputs = (
  channel: ChannelDraft | undefined
): ChannelInputs => ({
  discordChats:
    channel?.type === "discord" ? channel.allowedChatIds.join(", ") : "",
  discordToken: channel?.type === "discord" ? channel.botToken : "",
  slackAppToken: channel?.type === "slack" ? channel.appToken : "",
  slackBotToken: channel?.type === "slack" ? channel.botToken : "",
  slackChats:
    channel?.type === "slack" ? channel.allowedChatIds.join(", ") : "",
  telegramChats:
    channel?.type === "telegram" ? channel.allowedChatIds.join(", ") : "",
  telegramToken: channel?.type === "telegram" ? channel.botToken : "",
});

const CHANNEL_OPTIONS: readonly SelectOption<
  "none" | "telegram" | "slack" | "discord"
>[] = [
  {
    description: "Use CLI chat and web dashboard only",
    label: "Skip for now",
    value: "none",
  },
  {
    description: "Long polling via BotFather token",
    label: "Telegram",
    value: "telegram",
  },
  {
    description: "Socket Mode (xoxb + xapp tokens)",
    label: "Slack",
    value: "slack",
  },
  {
    description: "Bot token + allowed channel/DM snowflakes",
    label: "Discord",
    value: "discord",
  },
];

interface ChannelStepProps {
  readonly step:
    | "adv-channel"
    | "adv-telegram-token"
    | "adv-telegram-chats"
    | "adv-slack-bot"
    | "adv-slack-app"
    | "adv-slack-chats"
    | "adv-discord-token"
    | "adv-discord-chats";
  readonly progress: string | undefined;
  readonly channel: ChannelDraft | undefined;
  readonly inputs: ChannelInputs;
  readonly onUpdateInputs: (patch: Partial<ChannelInputs>) => void;
  readonly onChannel: (value: ChannelDraft | undefined) => void;
  readonly onGoTo: (next: AdvancedStep | "writing") => void;
  readonly onBack: () => void;
  readonly onCancel: () => void;
}

const ChannelSteps = ({
  step,
  progress,
  channel,
  inputs,
  onUpdateInputs,
  onChannel,
  onGoTo,
  onBack,
  onCancel,
}: ChannelStepProps) => {
  if (step === "adv-channel") {
    const selectedType = channel?.type ?? "none";

    const initialIndex = Math.max(
      0,
      CHANNEL_OPTIONS.findIndex((item) => item.value === selectedType)
    );

    return (
      <Box key={step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={progress}
          subtitle="Optional: connect a messaging platform to this Agent."
          title="Messaging channel"
        />
        <SelectList<"none" | "telegram" | "slack" | "discord">
          initialIndex={initialIndex}
          onBack={onBack}
          onCancel={onCancel}
          onSelect={(choice) => {
            if (choice === "none") {
              onChannel(undefined);
              onGoTo("adv-web-search");
            } else if (choice === "telegram") {
              onGoTo("adv-telegram-token");
            } else if (choice === "slack") {
              onGoTo("adv-slack-bot");
            } else {
              onGoTo("adv-discord-token");
            }
          }}
          options={CHANNEL_OPTIONS}
        />
      </Box>
    );
  }

  if (step === "adv-telegram-token") {
    return (
      <Box key={step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={progress}
          subtitle="Saved as TELEGRAM_BOT_TOKEN in secrets.yaml."
          title="Telegram bot token"
        />
        <TextPrompt
          initialValue={inputs.telegramToken}
          label="Bot token (from @BotFather)"
          masked
          onBack={onBack}
          onCancel={onCancel}
          onSubmit={(value) => {
            onUpdateInputs({ telegramToken: value.trim() });
            onGoTo("adv-telegram-chats");
          }}
          validate={(value) =>
            value.trim() === "" ? "Bot token is required." : undefined
          }
        />
      </Box>
    );
  }

  if (step === "adv-telegram-chats") {
    return (
      <Box key={step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={progress}
          subtitle="Comma-separated numeric Telegram user or group chat IDs."
          title="Telegram allowed chat IDs"
        />
        <TextPrompt
          initialValue={inputs.telegramChats}
          label="Allowed chat IDs"
          onBack={onBack}
          onCancel={onCancel}
          onSubmit={(value) => {
            const trimmed = value.trim();

            onUpdateInputs({ telegramChats: trimmed });
            onChannel({
              allowedChatIds: parseCsvList(trimmed),
              botToken: inputs.telegramToken,
              type: "telegram",
            });
            onGoTo("adv-web-search");
          }}
          placeholder="e.g. 123456789"
          validate={validateTelegramIds}
        />
      </Box>
    );
  }

  if (step === "adv-slack-bot") {
    return (
      <Box key={step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={progress}
          subtitle="Saved as SLACK_BOT_TOKEN in secrets.yaml."
          title="Slack bot token (xoxb-...)"
        />
        <TextPrompt
          initialValue={inputs.slackBotToken}
          label="Bot token"
          masked
          onBack={onBack}
          onCancel={onCancel}
          onSubmit={(value) => {
            onUpdateInputs({ slackBotToken: value.trim() });
            onGoTo("adv-slack-app");
          }}
          validate={(value) =>
            value.trim() === "" ? "Slack bot token is required." : undefined
          }
        />
      </Box>
    );
  }

  if (step === "adv-slack-app") {
    return (
      <Box key={step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={progress}
          subtitle="Saved as SLACK_APP_TOKEN in secrets.yaml (for Socket Mode)."
          title="Slack app-level token (xapp-...)"
        />
        <TextPrompt
          initialValue={inputs.slackAppToken}
          label="App token"
          masked
          onBack={onBack}
          onCancel={onCancel}
          onSubmit={(value) => {
            onUpdateInputs({ slackAppToken: value.trim() });
            onGoTo("adv-slack-chats");
          }}
          validate={(value) =>
            value.trim() === "" ? "Slack app token is required." : undefined
          }
        />
      </Box>
    );
  }

  if (step === "adv-slack-chats") {
    return (
      <Box key={step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={progress}
          subtitle="Comma-separated Slack channel or DM IDs (e.g. C01234567, D01234567)."
          title="Slack allowed channel/DM IDs"
        />
        <TextPrompt
          initialValue={inputs.slackChats}
          label="Allowed chat IDs"
          onBack={onBack}
          onCancel={onCancel}
          onSubmit={(value) => {
            const trimmed = value.trim();

            onUpdateInputs({ slackChats: trimmed });
            onChannel({
              allowedChatIds: parseCsvList(trimmed),
              appToken: inputs.slackAppToken,
              botToken: inputs.slackBotToken,
              type: "slack",
            });
            onGoTo("adv-web-search");
          }}
          placeholder="C01234567"
          validate={(value) =>
            parseCsvList(value).length === 0
              ? "Enter at least one channel or DM ID."
              : undefined
          }
        />
      </Box>
    );
  }

  if (step === "adv-discord-token") {
    return (
      <Box key={step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={progress}
          subtitle="Saved as DISCORD_BOT_TOKEN in secrets.yaml."
          title="Discord bot token"
        />
        <TextPrompt
          initialValue={inputs.discordToken}
          label="Bot token"
          masked
          onBack={onBack}
          onCancel={onCancel}
          onSubmit={(value) => {
            onUpdateInputs({ discordToken: value.trim() });
            onGoTo("adv-discord-chats");
          }}
          validate={(value) =>
            value.trim() === "" ? "Discord bot token is required." : undefined
          }
        />
      </Box>
    );
  }

  return (
    <Box key={step} flexDirection="column" paddingY={1}>
      <StepHeader
        stepLabel={progress}
        subtitle="Comma-separated numeric Discord channel or DM IDs (snowflakes)."
        title="Discord allowed channel IDs"
      />
      <TextPrompt
        initialValue={inputs.discordChats}
        label="Allowed channel IDs"
        onBack={onBack}
        onCancel={onCancel}
        onSubmit={(value) => {
          const trimmed = value.trim();

          onUpdateInputs({ discordChats: trimmed });
          onChannel({
            allowedChatIds: parseCsvList(trimmed),
            botToken: inputs.discordToken,
            type: "discord",
          });
          onGoTo("adv-web-search");
        }}
        placeholder="123456789012345678"
        validate={validateDiscordIds}
      />
    </Box>
  );
};

/** Renders all Advanced Setup wizard steps (agent, thinking, daemon, channels, plugins, service). */
export const AdvancedStepView = (props: AdvancedStepProps) => {
  const [portWarning, setPortWarning] = useState<string | undefined>();
  const [checkingPort, setCheckingPort] = useState(false);
  const portCheckSeq = useRef(0);

  const [channelInputs, setChannelInputs] = useState<ChannelInputs>(() =>
    initialChannelInputs(props.channel)
  );

  const updateChannelInputs = (patch: Partial<ChannelInputs>): void => {
    setChannelInputs((current) => ({ ...current, ...patch }));
  };

  if (props.step === "adv-agent") {
    return (
      <Box key={props.step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle={
            props.verifyLatencyMs === undefined
              ? "Lowercase letters, digits, and hyphens."
              : `✓ Verified ${props.providerId}/${props.modelId} in ${props.verifyLatencyMs}ms`
          }
          title="Agent name"
        />
        <TextPrompt
          defaultValue={props.agentName}
          label="Agent name"
          onBack={props.onBack}
          onCancel={props.onCancel}
          onSubmit={(value) => {
            props.onAgentName(value.trim());
            props.onGoTo("adv-thinking");
          }}
          validate={(value) =>
            decode(AgentNameSchema, value.trim()).ok
              ? undefined
              : "Use lowercase letters, digits, and hyphens (e.g. default, work)."
          }
        />
      </Box>
    );
  }

  if (props.step === "adv-thinking") {
    const levels: readonly SelectOption<ThinkingLevel>[] = [
      { description: "No extended reasoning", label: "off", value: "off" },
      { description: "Light reasoning", label: "low", value: "low" },
      {
        badge: "Balanced",
        badgeColor: "cyan",
        description: "Moderate reasoning budget",
        label: "medium",
        value: "medium",
      },
      { description: "Maximum reasoning depth", label: "high", value: "high" },
    ];

    const initialIndex = Math.max(
      0,
      levels.findIndex((item) => item.value === (props.thinking ?? "off"))
    );

    return (
      <Box key={props.step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle="Controls extended thinking for reasoning-capable models."
          title="Thinking level"
        />
        <SelectList<ThinkingLevel>
          initialIndex={initialIndex}
          onBack={props.onBack}
          onCancel={props.onCancel}
          onSelect={(chosen) => {
            props.onThinking(chosen);
            props.onGoTo("adv-instructions");
          }}
          options={levels}
        />
      </Box>
    );
  }

  if (props.step === "adv-instructions") {
    return (
      <Box key={props.step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle="Optional system prompt added to this Agent. Press Enter to skip."
          title="Custom instructions"
        />
        <TextPrompt
          initialValue={props.instructions}
          label="Instructions (optional)"
          onBack={props.onBack}
          onCancel={props.onCancel}
          onSubmit={(value) => {
            props.onInstructions(value.trim());
            props.onGoTo("adv-daemon-host");
          }}
          placeholder="Leave blank for default behavior"
        />
      </Box>
    );
  }

  if (props.step === "adv-daemon-host") {
    return (
      <Box key={props.step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle="Bind address for the Control Server & web dashboard."
          title="Daemon host"
        />
        <TextPrompt
          defaultValue={props.daemonHost}
          label="Host"
          onBack={props.onBack}
          onCancel={props.onCancel}
          onSubmit={(value) => {
            const trimmed = value.trim();

            props.onDaemonHost(trimmed);

            if (isLoopbackHost(trimmed)) {
              props.onGoTo("adv-daemon-port");
            } else {
              props.onGoTo("adv-host-warn");
            }
          }}
          validate={(value) =>
            value.trim() === "" ? "Host cannot be empty." : undefined
          }
        />
      </Box>
    );
  }

  if (props.step === "adv-host-warn") {
    return (
      <Box key={props.step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle="Non-loopback hosts expose the Control Server on the network."
          title="Network bind warning"
        />
        <Box
          borderColor="yellow"
          borderStyle="round"
          marginBottom={1}
          paddingX={1}
        >
          <Text color="yellow">
            ⚠ {props.daemonHost} is not a loopback address. Wheatley&apos;s
            Control Server has no built-in login; only bind non-loopback behind
            a trusted firewall or tunnel.
          </Text>
        </Box>
        <SelectList<"loopback" | "keep">
          onBack={props.onBack}
          onCancel={props.onCancel}
          onSelect={(choice) => {
            if (choice === "loopback") {
              props.onDaemonHost("127.0.0.1");
            }

            props.onStep("adv-daemon-port");
          }}
          options={[
            {
              badge: "Recommended",
              badgeColor: "green",
              label: "Use 127.0.0.1 (local only)",
              value: "loopback",
            },
            {
              label: `Keep ${props.daemonHost} anyway`,
              value: "keep",
            },
          ]}
        />
      </Box>
    );
  }

  if (props.step === "adv-daemon-port") {
    return (
      <Box key={props.step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle={`We will check if the port is free on ${props.daemonHost}.`}
          title="Daemon port"
        />
        {checkingPort ? (
          <SpinnerLine
            hint="Checking local TCP availability..."
            label={`Checking ${props.daemonHost}:${props.daemonPort}`}
          />
        ) : (
          <TextPrompt
            defaultValue={String(props.daemonPort)}
            label="Port"
            onBack={() => {
              portCheckSeq.current += 1;
              setCheckingPort(false);
              props.onBack();
            }}
            onCancel={() => {
              portCheckSeq.current += 1;
              setCheckingPort(false);
              props.onCancel();
            }}
            onSubmit={(value) => {
              if (checkingPort) {
                return;
              }

              const parsed = Number(value.trim());

              props.onDaemonPort(parsed);
              setCheckingPort(true);
              portCheckSeq.current += 1;
              const currentSeq = portCheckSeq.current;

              const check = async (): Promise<void> => {
                const result = await checkPortAvailable(
                  props.daemonHost,
                  parsed
                );

                if (portCheckSeq.current !== currentSeq) {
                  return;
                }

                setCheckingPort(false);

                if (result.available) {
                  setPortWarning(undefined);
                  props.onGoTo("adv-channel");
                } else {
                  setPortWarning(result.reason);
                  props.onGoTo("adv-port-warn");
                }
              };

              void check();
            }}
            validate={(value) => {
              const parsed = Number(value.trim());

              return Number.isInteger(parsed) &&
                parsed >= MIN_PORT &&
                parsed <= MAX_PORT
                ? undefined
                : `Enter an integer between ${MIN_PORT} and ${MAX_PORT}.`;
            }}
          />
        )}
      </Box>
    );
  }

  if (props.step === "adv-port-warn") {
    return (
      <Box key={props.step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle="Another process may already be listening on this port."
          title="Port warning"
        />
        <Box
          borderColor="yellow"
          borderStyle="round"
          marginBottom={1}
          paddingX={1}
        >
          <Text color="yellow">
            ⚠ {portWarning ?? `Port ${props.daemonPort} is busy.`}
          </Text>
        </Box>
        <SelectList<"change" | "keep">
          onBack={props.onBack}
          onCancel={props.onCancel}
          onSelect={(choice) => {
            if (choice === "change") {
              props.onBack();
            } else {
              props.onGoTo("adv-channel");
            }
          }}
          options={[
            { label: "Choose a different port", value: "change" },
            { label: `Keep port ${props.daemonPort} anyway`, value: "keep" },
          ]}
        />
      </Box>
    );
  }

  if (props.step === "adv-web-search") {
    return (
      <Box key={props.step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle="Gives your Agent built-in web search (works keyless out of the box)."
          title="Enable bundled web-search plugin?"
        />
        <SelectList<boolean>
          onBack={props.onBack}
          onCancel={props.onCancel}
          onSelect={(choice) => {
            props.onWebSearch(choice);
            props.onGoTo(props.hasServiceInstaller ? "adv-service" : "writing");
          }}
          options={[
            {
              badge: "Recommended",
              badgeColor: "green",
              label: "Yes, enable web-search",
              value: true,
            },
            { label: "No, skip for now", value: false },
          ]}
        />
      </Box>
    );
  }

  if (props.step === "adv-service") {
    return (
      <Box key={props.step} flexDirection="column" paddingY={1}>
        <StepHeader
          stepLabel={props.progress}
          subtitle="Opt-in: registers a launchd (macOS) or systemd --user (Linux) background unit."
          title="Install background daemon service?"
        />
        <SelectList<boolean>
          onBack={props.onBack}
          onCancel={props.onCancel}
          onSelect={(choice) => {
            props.onInstallService(choice);
            props.onGoTo("writing");
          }}
          options={[
            {
              description:
                "You can always run `wheatley service install` later",
              label: "No, run manually when needed",
              value: false,
            },
            {
              description: "Install user background service now",
              label: "Yes, install background service",
              value: true,
            },
          ]}
        />
      </Box>
    );
  }

  return (
    <ChannelSteps
      channel={props.channel}
      inputs={channelInputs}
      onBack={props.onBack}
      onCancel={props.onCancel}
      onChannel={props.onChannel}
      onGoTo={props.onGoTo}
      onUpdateInputs={updateChannelInputs}
      progress={props.progress}
      step={props.step}
    />
  );
};

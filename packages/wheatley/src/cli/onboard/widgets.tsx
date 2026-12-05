import { Box, Text, useInput, usePaste } from "ink";
import { useEffect, useState } from "react";

const SPINNER_FRAMES = ["◐", "◓", "◑", "◒"] as const;
const SPINNER_INTERVAL_MS = 120;
const MIN_VISIBLE_OPTIONS = 5;
const MAX_VISIBLE_OPTIONS = 12;
const TERMINAL_CHROME_ROWS = 12;
const DEFAULT_TERMINAL_ROWS = 24;
const GRAPHEMES = new Intl.Segmenter();

const dropLastGrapheme = (value: string): string => {
  const segments = [...GRAPHEMES.segment(value)];

  if (segments.length <= 1) {
    return "";
  }

  return segments
    .slice(0, -1)
    .map((segment) => segment.segment)
    .join("");
};

/** One selectable item in `SelectList`. */
export interface SelectOption<T> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
  readonly badge?: string;
  readonly badgeColor?: "cyan" | "green" | "yellow" | "gray";
}

interface SelectListProps<T> {
  readonly options: readonly SelectOption<T>[];
  readonly initialIndex?: number;
  readonly onSelect: (value: T) => void;
  readonly onBack?: () => void;
  readonly onCancel: () => void;
}

/** Keyboard-navigable list supporting arrows, j/k, Enter, Esc (back), and Ctrl+C (cancel). */
export const SelectList = <T,>({
  options,
  initialIndex = 0,
  onSelect,
  onBack,
  onCancel,
}: SelectListProps<T>) => {
  const safeInitial =
    options.length === 0
      ? 0
      : Math.min(Math.max(0, initialIndex), options.length - 1);

  const [selected, setSelected] = useState(safeInitial);

  useEffect(() => {
    setSelected(safeInitial);
  }, [safeInitial, options.length]);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      onCancel();

      return;
    }

    if (key.escape && onBack !== undefined) {
      onBack();

      return;
    }

    if (options.length === 0) {
      return;
    }

    if (key.upArrow || input === "k") {
      setSelected((current) => (current - 1 + options.length) % options.length);
    } else if (key.downArrow || input === "j") {
      setSelected((current) => (current + 1) % options.length);
    } else if (key.return) {
      const choice = options[selected];

      if (choice !== undefined) {
        onSelect(choice.value);
      }
    }
  });

  const rows = process.stdout.rows ?? DEFAULT_TERMINAL_ROWS;

  const maxVisible = Math.min(
    MAX_VISIBLE_OPTIONS,
    Math.max(MIN_VISIBLE_OPTIONS, rows - TERMINAL_CHROME_ROWS)
  );

  const windowed = options.length > maxVisible;

  const windowStart = windowed
    ? Math.min(
        Math.max(0, selected - Math.floor(maxVisible / 2)),
        Math.max(0, options.length - maxVisible)
      )
    : 0;

  const windowEnd = windowed ? windowStart + maxVisible : options.length;
  const visibleOptions = options.slice(windowStart, windowEnd);

  const hintParts = [
    "↑/↓ or j/k move",
    "Enter select",
    ...(onBack === undefined ? [] : ["Esc back"]),
    "Ctrl+C cancel",
  ];

  return (
    <Box flexDirection="column">
      {windowed && windowStart > 0 ? (
        <Text dimColor> ↑ {windowStart} more above</Text>
      ) : undefined}
      {visibleOptions.map((option, offset) => {
        const index = windowStart + offset;
        const active = index === selected;

        return (
          <Box key={`${option.label}-${index}`} flexDirection="row">
            <Box flexShrink={0}>
              <Text color={active ? "cyan" : undefined}>
                {active ? "› " : "  "}
              </Text>
            </Box>
            <Box flexGrow={1}>
              <Text>
                <Text bold={active} color={active ? "cyan" : undefined}>
                  {option.label}
                </Text>
                {option.badge === undefined ? undefined : (
                  <Text color={option.badgeColor ?? "green"}>
                    {" "}
                    {option.badge}
                  </Text>
                )}
                {option.description === undefined ? undefined : (
                  <Text dimColor> · {option.description}</Text>
                )}
              </Text>
            </Box>
          </Box>
        );
      })}
      {windowed && windowEnd < options.length ? (
        <Text dimColor> ↓ {options.length - windowEnd} more below</Text>
      ) : undefined}
      <Box marginTop={1}>
        <Text dimColor>{hintParts.join(" · ")}</Text>
      </Box>
    </Box>
  );
};

const CTRL_U = "\u0015";
const MIN_PRINTABLE_CODE = 0x20;
const DEL_CHAR_CODE = 0x7f;

const stripControlChars = (raw: string): string => {
  let out = "";

  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;

    if (code >= MIN_PRINTABLE_CODE && code !== DEL_CHAR_CODE) {
      out += ch;
    }
  }

  return out;
};

interface TextChunkUpdate {
  readonly changed: boolean;
  readonly next: string;
}

const applyTextChunk = (current: string, raw: string): TextChunkUpdate => {
  if (raw.includes(CTRL_U)) {
    const tail = raw.split(CTRL_U).at(-1) ?? "";

    return { changed: true, next: stripControlChars(tail) };
  }

  const cleaned = stripControlChars(raw);

  return cleaned === ""
    ? { changed: false, next: current }
    : { changed: true, next: `${current}${cleaned}` };
};

interface TextPromptProps {
  readonly label: string;
  readonly placeholder?: string;
  readonly defaultValue?: string;
  readonly initialValue?: string;
  readonly masked?: boolean;
  readonly hint?: string;
  readonly validate?: (value: string) => string | undefined;
  readonly onSubmit: (value: string) => void;
  readonly onBack?: () => void;
  readonly onCancel: () => void;
}

/** Single-line text prompt with paste support, optional masking, validation, Back, and Ctrl+C handling. */
export const TextPrompt = ({
  label,
  placeholder,
  defaultValue,
  initialValue = "",
  masked = false,
  hint,
  validate,
  onSubmit,
  onBack,
  onCancel,
}: TextPromptProps) => {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | undefined>();

  usePaste((pasted) => {
    const cleaned = stripControlChars(pasted.replaceAll(/[\r\n]+/gu, ""));

    if (cleaned !== "") {
      setValue((current) => `${current}${cleaned}`);
      setError(undefined);
    }
  });

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      onCancel();

      return;
    }

    if (key.escape && onBack !== undefined) {
      onBack();

      return;
    }

    if (key.return) {
      const candidate =
        value === "" && defaultValue !== undefined ? defaultValue : value;

      const problem = validate?.(candidate);

      if (problem !== undefined) {
        setError(problem);

        return;
      }

      onSubmit(candidate);

      return;
    }

    if ((key.ctrl && input.toLowerCase() === "u") || input === CTRL_U) {
      setValue("");
      setError(undefined);

      return;
    }

    if (key.backspace || key.delete) {
      setValue((current) => dropLastGrapheme(current));
      setError(undefined);

      return;
    }

    if (!key.ctrl && !key.meta && input !== "") {
      const updated = applyTextChunk(value, input);

      if (updated.changed) {
        setValue(updated.next);
        setError(undefined);
      }
    }
  });

  const displayValue = masked ? "•".repeat(value.length) : value;

  const fallbackPlaceholder =
    defaultValue === undefined
      ? placeholder
      : `${defaultValue} (Enter for default)`;

  const hintParts = [
    "Enter confirm",
    ...(onBack === undefined ? [] : ["Esc back"]),
    "Ctrl+U clear",
    "Ctrl+C cancel",
  ];

  return (
    <Box flexDirection="column">
      <Text bold>{label}</Text>
      {hint === undefined ? undefined : <Text dimColor>{hint}</Text>}
      <Box
        borderColor={error === undefined ? "cyan" : "red"}
        borderStyle="round"
        marginTop={1}
        paddingX={1}
      >
        <Text color="cyan">› </Text>
        {displayValue === "" ? (
          <Text dimColor>{fallbackPlaceholder ?? ""}</Text>
        ) : (
          <Text>{displayValue}</Text>
        )}
        <Text inverse> </Text>
      </Box>
      {error === undefined ? undefined : (
        <Box marginTop={1}>
          <Text color="red">✗ {error}</Text>
        </Box>
      )}
      <Box marginTop={1}>
        <Text dimColor>{hintParts.join(" · ")}</Text>
      </Box>
    </Box>
  );
};

interface SpinnerLineProps {
  readonly label: string;
  readonly hint?: string;
}

/** Animated spinner matching Wheatley's cyan orb motif. */
export const SpinnerLine = ({ label, hint }: SpinnerLineProps) => {
  const [frameIndex, setFrameIndex] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setFrameIndex((current) => (current + 1) % SPINNER_FRAMES.length);
    }, SPINNER_INTERVAL_MS);

    return () => {
      clearInterval(timer);
    };
  }, []);

  const frame = SPINNER_FRAMES[frameIndex] ?? "◐";

  return (
    <Box flexDirection="column">
      <Text>
        <Text color="cyan">{frame} </Text>
        <Text>{label}</Text>
      </Text>
      {hint === undefined ? undefined : (
        <Box marginTop={1}>
          <Text dimColor>{hint}</Text>
        </Box>
      )}
    </Box>
  );
};

interface StepHeaderProps {
  readonly stepLabel?: string;
  readonly title: string;
  readonly subtitle?: string;
}

/** Header for each wizard step showing progress and context. */
export const StepHeader = ({ stepLabel, title, subtitle }: StepHeaderProps) => (
  <Box flexDirection="column" marginBottom={1}>
    <Text>
      <Text bold color="cyan">
        ◉ wheatley onboard
      </Text>
      {stepLabel === undefined ? undefined : (
        <Text dimColor> · {stepLabel}</Text>
      )}
    </Text>
    <Text bold>{title}</Text>
    {subtitle === undefined ? undefined : <Text dimColor>{subtitle}</Text>}
  </Box>
);

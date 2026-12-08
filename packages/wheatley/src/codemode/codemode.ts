import { isJsonValue } from "@wheatley-ai/protocol";
import type { JsonValue } from "@wheatley-ai/protocol";
import type {
  JsonSchema,
  ToolContent,
  ToolContext,
  ToolResult,
} from "@wheatley-ai/sdk";
import { Host, Runtime } from "psychoscript";
import type { Diagnostic, Json } from "psychoscript";
import { Type } from "typebox";
import { Value } from "typebox/value";

import type {
  AgentExtensions,
  ToolDescriptor,
} from "../contracts/extension-catalog.js";
import { errorMessage } from "../core/error-message.js";
import { toolErrorResult } from "../core/tool-routing.js";
import {
  bindCodemodeTools,
  formatCodemodeDescription,
} from "./declarations.js";
import type { BoundCodemodeTool } from "./declarations.js";

/** The canonical name of the Psychoscript Code Mode Tool exposed to the model. */
export const CODEMODE_TOOL_NAME = "execute_code";

/** Default maximum output bytes captured from a Psychoscript run (logs + return value). */
export const DEFAULT_CODEMODE_MAX_OUTPUT_BYTES = 128_000;

/** Default active execution timeout for a Psychoscript program in milliseconds. */
export const DEFAULT_CODEMODE_TIMEOUT_MS = 10 * 60 * 1000;

/** Input schema for the `execute_code` Tool. */
export const CODEMODE_INPUT_SCHEMA: JsonSchema = {
  additionalProperties: false,
  properties: {
    code: {
      description:
        "Plain JavaScript program to run in the Psychoscript VM. Top-level await and return are supported.",
      minLength: 1,
      type: "string",
    },
  },
  required: ["code"],
  type: "object",
};

const ExecuteCodeInputSchema = Type.Object(
  { code: Type.String({ minLength: 1 }) },
  { additionalProperties: false }
);

const StringSchema = Type.String();
const ToolNameArgSchema = Type.String({ minLength: 1 });

/** Options for `createCodemodeSurface`. */
export interface CodemodeOptions {
  /** Maximum active execution time in milliseconds. Defaults to `DEFAULT_CODEMODE_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /** Maximum UTF-8 bytes captured from result and logs. Defaults to `DEFAULT_CODEMODE_MAX_OUTPUT_BYTES`. */
  readonly maxOutputBytes?: number;
}

/** A Psychoscript Code Mode surface wrapping an Agent's `AgentExtensions`. */
export interface CodemodeSurface {
  /** The single `execute_code` Tool descriptor sent to the model. */
  readonly tool: ToolDescriptor;
  /** Executes an `execute_code` call against the wrapped extensions. Never rejects. */
  readonly execute: (input: JsonValue, ctx: ToolContext) => Promise<ToolResult>;
}

interface HostNamespace {
  [key: string]: Host.Fn | HostNamespace;
}

const isHostNamespace = (
  value: Host.Fn | HostNamespace | undefined
): value is HostNamespace => value !== undefined && !(value instanceof Host.Fn);

const resultTextOf = (result: ToolResult): string =>
  result.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");

const imageBlocksOf = (result: ToolResult): ToolContent[] =>
  result.content.filter((block) => block.type === "image");

const formatValue = (value: Json): string =>
  Value.Check(StringSchema, value)
    ? value
    : (JSON.stringify(value, null, 2) ?? "");

const insertAtPath = (
  root: HostNamespace,
  path: readonly string[],
  leaf: Host.Fn
): void => {
  let current = root;

  for (const segment of path.slice(0, -1)) {
    const existing = current[segment];

    if (isHostNamespace(existing)) {
      current = existing;
    } else {
      const next: HostNamespace = {};

      current[segment] = next;
      current = next;
    }
  }

  const last = path.at(-1);

  if (last !== undefined) {
    current[last] = leaf;
  }
};

const invokeBoundTool = async (
  extensions: AgentExtensions,
  toolName: string,
  rawInput: JsonValue | undefined,
  ctx: ToolContext,
  callSignal: AbortSignal,
  capturedImages: ToolContent[]
): Promise<string> => {
  const normalized: JsonValue = rawInput === undefined ? {} : rawInput;
  const signal = AbortSignal.any([ctx.signal, callSignal]);

  const result = await extensions.executeTool(toolName, normalized, {
    ...ctx,
    signal,
  });

  const images = imageBlocksOf(result);

  if (images.length > 0) {
    capturedImages.push(...images);
  }

  const text = resultTextOf(result);

  if (result.isError === true) {
    throw Host.fail(
      "ToolError",
      text === "" ? `Tool ${toolName} failed` : text
    );
  }

  return text;
};

const parseToolInput = (toolName: string, args: readonly Json[]): JsonValue => {
  const [arg] = args;

  if (arg === undefined) {
    return {};
  }

  if (!isJsonValue(arg)) {
    throw Host.fail(
      "InvalidInput",
      `Tool ${toolName} requires a JSON-serializable input argument.`
    );
  }

  return arg;
};

const buildGlobals = (
  extensions: AgentExtensions,
  boundTools: readonly BoundCodemodeTool[],
  ctx: ToolContext,
  capturedImages: ToolContent[]
): HostNamespace => {
  const globals: HostNamespace = {};

  const validToolNames = new Set(
    boundTools.map((bound) => bound.descriptor.name)
  );

  for (const bound of boundTools) {
    const hostFn = Host.fn(
      async (args: readonly Json[], call) =>
        await invokeBoundTool(
          extensions,
          bound.descriptor.name,
          parseToolInput(bound.descriptor.name, args),
          ctx,
          call.signal,
          capturedImages
        ),
      { type: "async" }
    );

    insertAtPath(globals, bound.path, hostFn);
  }

  globals.tools = {
    call: Host.fn(
      async (args: readonly Json[], call) => {
        const [name, input] = args;

        if (
          !Value.Check(ToolNameArgSchema, name) ||
          !validToolNames.has(name)
        ) {
          const label = Value.Check(ToolNameArgSchema, name)
            ? name
            : JSON.stringify(name);

          throw Host.fail("UnknownTool", `Unknown Tool: ${label}`, [
            ...validToolNames,
          ]);
        }

        return await invokeBoundTool(
          extensions,
          name,
          parseToolInput(name, input === undefined ? [] : [input]),
          ctx,
          call.signal,
          capturedImages
        );
      },
      { type: "async" }
    ),
    list: Host.fn(() =>
      boundTools.map((bound) => ({
        description: bound.descriptor.description,
        name: bound.descriptor.name,
        path: bound.callExpression,
      }))
    ),
  };

  return globals;
};

const formatSuccessResult = (
  result: {
    readonly value: Json;
    readonly logs?: readonly string[];
    readonly warnings?: readonly Diagnostic[];
    readonly truncated?: boolean;
  },
  capturedImages: readonly ToolContent[]
): ToolResult => {
  const sections: string[] = [];

  if (result.logs !== undefined && result.logs.length > 0) {
    sections.push(`Logs:\n${result.logs.join("\n")}`);
  }

  if (result.value !== undefined) {
    sections.push(formatValue(result.value));
  }

  if (result.warnings !== undefined && result.warnings.length > 0) {
    sections.push(
      `Warnings:\n${result.warnings.map((warning) => warning.message).join("\n")}`
    );
  }

  if (result.truncated === true) {
    sections.push("[Output truncated]");
  }

  const text = sections.length > 0 ? sections.join("\n\n") : "undefined";

  return {
    content: [{ text, type: "text" }, ...capturedImages],
  };
};

const formatFailureResult = (result: {
  readonly error: Diagnostic;
  readonly logs?: readonly string[];
  readonly truncated?: boolean;
}): ToolResult => {
  const sections: string[] = [];

  if (result.logs !== undefined && result.logs.length > 0) {
    sections.push(`Logs:\n${result.logs.join("\n")}`);
  }

  sections.push(`${result.error.kind}: ${result.error.message}`);

  if (
    result.error.suggestions !== undefined &&
    result.error.suggestions.length > 0
  ) {
    sections.push(`Suggestions: ${result.error.suggestions.join(", ")}`);
  }

  if (result.truncated === true) {
    sections.push("[Output truncated]");
  }

  return toolErrorResult(sections.join("\n\n"));
};

/**
 * Wraps an Agent's `AgentExtensions` in a Psychoscript Code Mode surface.
 *
 * The model sees a single `execute_code` Tool with generated signatures for all underlying built-in, Plugin, MCP, and
 * module Tools, and runs confined JavaScript programs that call those Tools directly.
 */
export const createCodemodeSurface = (
  extensions: AgentExtensions,
  options: CodemodeOptions = {}
): CodemodeSurface => {
  const boundTools = bindCodemodeTools(extensions.tools());
  const timeoutMs = options.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS;

  const maxOutputBytes =
    options.maxOutputBytes ?? DEFAULT_CODEMODE_MAX_OUTPUT_BYTES;

  const tool: ToolDescriptor = {
    description: formatCodemodeDescription(boundTools),
    inputSchema: CODEMODE_INPUT_SCHEMA,
    name: CODEMODE_TOOL_NAME,
    source: "builtin",
  };

  const execute = async (
    input: JsonValue,
    ctx: ToolContext
  ): Promise<ToolResult> => {
    if (
      !Value.Check(ExecuteCodeInputSchema, input) ||
      input.code.trim() === ""
    ) {
      return toolErrorResult(
        "Invalid input for execute_code: expected an object with a non-empty `code` string."
      );
    }

    if (ctx.signal.aborted) {
      return toolErrorResult("execute_code was stopped before it started");
    }

    const capturedImages: ToolContent[] = [];

    const runtime = Runtime.make({
      globals: () => buildGlobals(extensions, boundTools, ctx, capturedImages),
      limits: { maxOutputBytes, timeoutMs },
      translate: { functions: "drop", promises: "await" },
    });

    try {
      const outcome = await runtime.execute(input.code, { signal: ctx.signal });

      return outcome.ok
        ? formatSuccessResult(outcome, capturedImages)
        : formatFailureResult(outcome);
    } catch (error) {
      return toolErrorResult(errorMessage(error));
    }
  };

  return { execute, tool };
};

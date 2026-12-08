import type { JsonSchema, Tool, ToolResult } from "@wheatley-ai/sdk";

import type {
  ToolDescriptor,
  ToolProvider,
} from "../contracts/extension-catalog.js";
import { canonicalToolName } from "../contracts/tool-names.js";
import { errorMessage } from "../core/error-message.js";
import { readFileTool } from "./read-file.js";
import { shellTool } from "./shell.js";
import { writeFileTool } from "./write-file.js";

/** The built-in Tools. */
export const BUILTIN_TOOLS: readonly {
  readonly tool: Tool;
}[] = [{ tool: readFileTool }, { tool: writeFileTool }, { tool: shellTool }];

const errorResult = (message: string): ToolResult => ({
  content: [{ text: message, type: "text" }],
  isError: true,
});

const plainSchema = (tool: Tool): JsonSchema =>
  "~standard" in tool.inputSchema ? { type: "object" } : tool.inputSchema;

/**
 * Creates the `ToolProvider` of the built-in Tools `read_file`, `write_file`, and `shell`. Each Agent gets its own
 * instance. The provider holds no resources, so `close` only blocks later calls.
 */
export const createBuiltinToolProvider = (): ToolProvider => {
  const tools = new Map(
    BUILTIN_TOOLS.map((entry) => [
      canonicalToolName({ kind: "builtin" }, entry.tool.name),
      entry,
    ])
  );

  let closed = false;

  return {
    close: async () => {
      closed = true;
      await Promise.resolve();
    },
    execute: async (name, input, ctx) => {
      const entry = tools.get(name);

      if (entry === undefined || closed) {
        return errorResult(`Unknown Tool: ${name}`);
      }

      if (ctx.signal.aborted) {
        return errorResult(`${name} was stopped before it started`);
      }

      try {
        return await entry.tool.execute(input, ctx);
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    },
    health: () => [],
    tools: (): readonly ToolDescriptor[] =>
      [...tools.entries()].map(([name, entry]) => ({
        description: entry.tool.description,
        inputSchema: plainSchema(entry.tool),
        name,
        source: "builtin",
      })),
  };
};

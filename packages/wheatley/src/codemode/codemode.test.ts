import type { JsonValue } from "@wheatley-ai/protocol";
import type { ToolContext, ToolResult } from "@wheatley-ai/sdk";
import { describe, expect, it } from "vitest";

import type {
  AgentExtensions,
  ToolDescriptor,
} from "../contracts/extension-catalog.js";
import { silentLogger } from "../core/test-support.js";
import { CODEMODE_TOOL_NAME, createCodemodeSurface } from "./codemode.js";
import { bindCodemodeTools } from "./declarations.js";

const toolContext = (signal = new AbortController().signal): ToolContext => ({
  agentName: "home",
  chat: null,
  conversationId: "conv-1",
  log: silentLogger,
  runId: "run-1",
  signal,
  toolCallId: "call-1",
  workspaceDir: "/tmp/workspace",
});

const textOf = (result: ToolResult): string =>
  result.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");

const fakeExtensions = (
  descriptors: readonly ToolDescriptor[],
  handler: (
    name: string,
    input: JsonValue,
    ctx: ToolContext
  ) => Promise<ToolResult>
): AgentExtensions => ({
  close: async () => {
    await Promise.resolve();
  },
  executeTool: handler,
  frontends: () => new Map(),
  health: () => ({ mcpServers: [], plugins: [], skillWarnings: [] }),
  skillCatalogPrompt: () => "",
  skills: () => [],
  tools: () => descriptors,
});

const sampleDescriptors: readonly ToolDescriptor[] = [
  {
    description: "Read a file from the workspace",
    inputSchema: {
      properties: { path: { type: "string" } },
      required: ["path"],
      type: "object",
    },
    name: "read_file",
    source: "builtin",
  },
  {
    description: "Search the web",
    inputSchema: {
      properties: {
        limit: { type: "integer" },
        query: { type: "string" },
      },
      required: ["query"],
      type: "object",
    },
    name: "web-search:search",
    source: "plugin",
  },
  {
    description: "List GitHub issues",
    inputSchema: {
      properties: {
        state: { enum: ["open", "closed"], type: "string" },
      },
      type: "object",
    },
    name: "mcp:github:list-issues",
    source: "mcp",
  },
];

describe("bindCodemodeTools", () => {
  it("maps built-ins, plugins, and MCP tools to sanitized JS paths", () => {
    const bound = bindCodemodeTools(sampleDescriptors);

    expect(
      bound.map((entry) => [entry.descriptor.name, entry.callExpression])
    ).toStrictEqual([
      ["read_file", "read_file"],
      ["web-search:search", "web_search.search"],
      ["mcp:github:list-issues", "mcp.github.list_issues"],
    ]);
  });

  it("disambiguates colliding sanitized paths deterministically", () => {
    const colliding: readonly ToolDescriptor[] = [
      {
        description: "First",
        inputSchema: { type: "object" },
        name: "my-plugin:do-thing",
        source: "plugin",
      },
      {
        description: "Second",
        inputSchema: { type: "object" },
        name: "my_plugin:do_thing",
        source: "plugin",
      },
    ];

    const bound = bindCodemodeTools(colliding);

    expect(bound.map((entry) => entry.callExpression)).toStrictEqual([
      "my_plugin.do_thing",
      "my_plugin.do_thing_2",
    ]);
  });
});

describe("createCodemodeSurface", () => {
  it("exposes a single execute_code tool with generated TypeScript signatures", () => {
    const surface = createCodemodeSurface(
      fakeExtensions(sampleDescriptors, async () => {
        await Promise.resolve();

        return { content: [{ text: "ok", type: "text" }] };
      })
    );

    expect(surface.tool.name).toBe(CODEMODE_TOOL_NAME);
    expect(surface.tool.description).toContain(
      "- read_file(input: { path: string }): Promise<string>"
    );
    expect(surface.tool.description).toContain(
      "- web_search.search(input: { limit?: number; query: string }): Promise<string>"
    );
    expect(surface.tool.description).toContain(
      '- mcp.github.list_issues(input?: { state?: "open" | "closed" }): Promise<string>'
    );
  });

  it("executes JS programs that chain built-in, plugin, and MCP tools", async () => {
    const calls: { readonly name: string; readonly input: JsonValue }[] = [];

    const extensions = fakeExtensions(
      sampleDescriptors,
      async (name, input) => {
        await Promise.resolve();
        calls.push({ input, name });

        if (name === "read_file") {
          return { content: [{ text: "wheatley", type: "text" }] };
        }

        if (name === "web-search:search") {
          return {
            content: [
              { text: JSON.stringify(["result-a", "result-b"]), type: "text" },
            ],
          };
        }

        if (name === "mcp:github:list-issues") {
          return {
            content: [
              { text: JSON.stringify([{ id: 1 }, { id: 2 }]), type: "text" },
            ],
          };
        }

        return { content: [{ text: "unknown", type: "text" }], isError: true };
      }
    );

    const surface = createCodemodeSurface(extensions);

    const result = await surface.execute(
      {
        code: `
          const topic = await read_file({ path: "topic.txt" });
          const hits = JSON.parse(await web_search.search({ query: topic, limit: 2 }));
          const issues = JSON.parse(await mcp.github.list_issues());
          console.log("found", hits.length, issues.length);
          return { topic, hits, issueCount: issues.length };
        `,
      },
      toolContext()
    );

    expect(result.isError).toBeUndefined();
    expect(calls).toStrictEqual([
      { input: { path: "topic.txt" }, name: "read_file" },
      { input: { limit: 2, query: "wheatley" }, name: "web-search:search" },
      { input: {}, name: "mcp:github:list-issues" },
    ]);
    expect(textOf(result)).toContain("Logs:\nfound 2 2");
    expect(textOf(result)).toContain('"topic": "wheatley"');
    expect(textOf(result)).toContain('"issueCount": 2');
  });

  it("supports tools.list() and tools.call(canonicalName, input)", async () => {
    const extensions = fakeExtensions(
      sampleDescriptors,
      async (name, input) => {
        await Promise.resolve();

        return {
          content: [{ text: `${name}:${JSON.stringify(input)}`, type: "text" }],
        };
      }
    );

    const surface = createCodemodeSurface(extensions);

    const result = await surface.execute(
      {
        code: `
          const catalog = tools.list();
          const out = await tools.call("mcp:github:list-issues", { state: "open" });
          return { count: catalog.length, out };
        `,
      },
      toolContext()
    );

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('"count": 3');
    expect(textOf(result)).toContain(
      'mcp:github:list-issues:{\\"state\\":\\"open\\"}'
    );
  });

  it("turns underlying Tool errors into catchable Host failures", async () => {
    const extensions = fakeExtensions(sampleDescriptors, async () => {
      await Promise.resolve();

      return {
        content: [{ text: "No such file", type: "text" }],
        isError: true,
      };
    });

    const surface = createCodemodeSurface(extensions);

    const caught = await surface.execute(
      {
        code: `
          try {
            await read_file({ path: "missing.txt" });
            return "unexpected";
          } catch (error) {
            return "caught:" + error.message;
          }
        `,
      },
      toolContext()
    );

    expect(caught.isError).toBeUndefined();
    expect(textOf(caught)).toContain("caught:No such file");

    const uncaught = await surface.execute(
      { code: 'await read_file({ path: "missing.txt" });' },
      toolContext()
    );

    expect(uncaught.isError).toBe(true);
    expect(textOf(uncaught)).toContain("ToolError");
    expect(textOf(uncaught)).toContain("No such file");
  });

  it("preserves image blocks returned by inner Tools", async () => {
    const extensions = fakeExtensions(sampleDescriptors, async () => {
      await Promise.resolve();

      return {
        content: [
          { text: "screenshot taken", type: "text" },
          { data: "AQID", mimeType: "image/png", type: "image" },
        ],
      };
    });

    const surface = createCodemodeSurface(extensions);

    const result = await surface.execute(
      { code: 'return await read_file({ path: "img.png" });' },
      toolContext()
    );

    expect(result.isError).toBeUndefined();
    expect(result.content).toStrictEqual([
      { text: "screenshot taken", type: "text" },
      { data: "AQID", mimeType: "image/png", type: "image" },
    ]);
  });

  it("confines execution with no ambient fs, process, or fetch and enforces timeout", async () => {
    const surface = createCodemodeSurface(
      fakeExtensions([], async () => {
        await Promise.resolve();

        return { content: [{ text: "", type: "text" }] };
      }),
      { timeoutMs: 100 }
    );

    const confined = await surface.execute(
      {
        code: "return { fs: typeof fs, process: typeof process, fetch: typeof fetch };",
      },
      toolContext()
    );

    expect(confined.isError).toBeUndefined();
    expect(JSON.parse(textOf(confined))).toStrictEqual({
      fetch: "undefined",
      fs: "undefined",
      process: "undefined",
    });

    const timedOut = await surface.execute(
      { code: "while (true) {}" },
      toolContext()
    );

    expect(timedOut.isError).toBe(true);
    expect(textOf(timedOut)).toContain("TimeoutExceeded");
  });
});

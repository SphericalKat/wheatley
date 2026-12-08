import { isJsonValue } from "@wheatley-ai/protocol";
import type { JsonValue } from "@wheatley-ai/protocol";
import type { JsonSchema } from "@wheatley-ai/sdk";
import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";

import type { ToolDescriptor } from "../contracts/extension-catalog.js";

/** A Tool bound to its JavaScript call path inside the Psychoscript VM. */
export interface BoundCodemodeTool {
  readonly descriptor: ToolDescriptor;
  /** The JS path segments, for example `["read_file"]`, `["notes", "add"]`, or `["mcp", "github", "create_issue"]`. */
  readonly path: readonly string[];
  /** Dotted JS expression used to invoke this Tool, for example `mcp.github.create_issue`. */
  readonly callExpression: string;
}

const MAX_SCHEMA_DEPTH = 4;
const MAX_DESCRIPTION_CHARS = 180;
const MAX_DECLARATION_CHARS = 32_000;
const INVALID_IDENTIFIER_CHARS = /[^A-Za-z0-9_$]/gu;
const STARTS_WITH_DIGIT = /^[0-9]/u;
const SAFE_PROPERTY_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const WHITESPACE = /\s+/gu;

const RESERVED_WORDS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "tools",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

/** Subset of JSON Schema fields used to render compact TypeScript parameter signatures. */
const SchemaNodeSchema = Type.Object({
  anyOf: Type.Optional(Type.Array(Type.Unknown())),
  const: Type.Optional(Type.Unknown()),
  enum: Type.Optional(Type.Array(Type.Unknown())),
  items: Type.Optional(Type.Unknown()),
  oneOf: Type.Optional(Type.Array(Type.Unknown())),
  properties: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  required: Type.Optional(Type.Array(Type.String())),
  type: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
});

type SchemaNode = Static<typeof SchemaNodeSchema>;

const sanitizeIdentifier = (segment: string, isTopLevel: boolean): string => {
  let cleaned = segment.replaceAll(INVALID_IDENTIFIER_CHARS, "_");

  if (cleaned === "" || STARTS_WITH_DIGIT.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }

  if (isTopLevel && RESERVED_WORDS.has(cleaned)) {
    cleaned = `${cleaned}_tool`;
  }

  return cleaned;
};

const rawPathFor = (canonicalName: string): readonly string[] => {
  const parts = canonicalName.split(":");

  return parts.map((part, index) => sanitizeIdentifier(part, index === 0));
};

/**
 * Maps every Tool descriptor to a unique JavaScript call path inside the Psychoscript VM.
 *
 * Built-in Tools become top-level functions (`read_file(input)`), Plugin Tools become two-level namespaces
 * (`web_search.search(input)`), and MCP Tools become three-level namespaces (`mcp.github.create_issue(input)`).
 */
export const bindCodemodeTools = (
  descriptors: readonly ToolDescriptor[]
): readonly BoundCodemodeTool[] => {
  const usedPaths = new Set<string>();
  const bound: BoundCodemodeTool[] = [];

  for (const descriptor of descriptors) {
    const base = rawPathFor(descriptor.name);
    let candidate = base;
    let suffix = 2;

    while (usedPaths.has(candidate.join("."))) {
      const last = base.at(-1) ?? "tool";

      candidate = [...base.slice(0, -1), `${last}_${suffix}`];
      suffix += 1;
    }

    const callExpression = candidate.join(".");

    usedPaths.add(callExpression);
    bound.push({ callExpression, descriptor, path: candidate });
  }

  return bound;
};

const formatPropertyKey = (key: string): string =>
  SAFE_PROPERTY_KEY.test(key) ? key : JSON.stringify(key);

const formatPrimitiveType = (typeName: string): string | undefined => {
  if (typeName === "string" || typeName === "boolean" || typeName === "null") {
    return typeName;
  }

  if (typeName === "number" || typeName === "integer") {
    return "number";
  }

  return undefined;
};

const formatObjectNode = (node: SchemaNode, depth: number): string => {
  if (node.properties === undefined) {
    return "Record<string, unknown>";
  }

  const required = new Set(node.required);
  const entries = Object.entries(node.properties);

  if (entries.length === 0) {
    return "{}";
  }

  const fields = entries.map(([key, value]) => {
    const opt = required.has(key) ? "" : "?";

    const fieldType = isJsonValue(value)
      ? formatSchemaNode(value, depth + 1)
      : "unknown";

    return `${formatPropertyKey(key)}${opt}: ${fieldType}`;
  });

  return `{ ${fields.join("; ")} }`;
};

const formatTypedNode = (
  node: SchemaNode,
  typeName: string,
  depth: number
): string => {
  const primitive = formatPrimitiveType(typeName);

  if (primitive !== undefined) {
    return primitive;
  }

  if (typeName === "array") {
    const itemType = isJsonValue(node.items)
      ? formatSchemaNode(node.items, depth + 1)
      : "unknown";

    return itemType.includes(" | ") ? `(${itemType})[]` : `${itemType}[]`;
  }

  if (typeName === "object") {
    return formatObjectNode(node, depth);
  }

  return "unknown";
};

const formatSchemaNode = (
  raw: JsonValue | JsonSchema | undefined,
  depth: number
): string => {
  if (depth > MAX_SCHEMA_DEPTH || !Value.Check(SchemaNodeSchema, raw)) {
    return "unknown";
  }

  if ("const" in raw) {
    return JSON.stringify(raw.const);
  }

  if (raw.enum !== undefined && raw.enum.length > 0) {
    return raw.enum.map((value) => JSON.stringify(value)).join(" | ");
  }

  if (raw.anyOf !== undefined && raw.anyOf.length > 0) {
    return raw.anyOf
      .map((branch) =>
        isJsonValue(branch) ? formatSchemaNode(branch, depth + 1) : "unknown"
      )
      .join(" | ");
  }

  if (raw.oneOf !== undefined && raw.oneOf.length > 0) {
    return raw.oneOf
      .map((branch) =>
        isJsonValue(branch) ? formatSchemaNode(branch, depth + 1) : "unknown"
      )
      .join(" | ");
  }

  if (Array.isArray(raw.type)) {
    return raw.type
      .map((entry) => formatTypedNode(raw, entry, depth))
      .join(" | ");
  }

  if (raw.type !== undefined) {
    return formatTypedNode(raw, raw.type, depth);
  }

  if (raw.properties !== undefined) {
    return formatObjectNode(raw, depth);
  }

  return "unknown";
};

const summarizeDescription = (description: string): string => {
  const singleLine = description.replaceAll(WHITESPACE, " ").trim();

  if (singleLine.length <= MAX_DESCRIPTION_CHARS) {
    return singleLine;
  }

  return `${singleLine.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`;
};

const hasRequiredProperties = (schema: JsonSchema): boolean =>
  Array.isArray(schema.required) && schema.required.length > 0;

/**
 * Formats the `execute_code` tool description with compact TypeScript signatures for all bound Tools so the model can
 * write valid JavaScript programs on the first turn without extra discovery round-trips.
 */
export const formatCodemodeDescription = (
  boundTools: readonly BoundCodemodeTool[]
): string => {
  const header = [
    "Execute a plain JavaScript program in the confined Psychoscript VM with access to all Agent Tools.",
    "Use this to call one or more Tools, loop, filter, and combine results in a single turn.",
    "Rules:",
    "- Write plain JavaScript (no TypeScript syntax, no `import` of files, no `fs`/`fetch`/`process`/`setTimeout`).",
    "- Top-level `await` and `return` are supported. Use `return <value>` or `console.log(...)` to return output.",
    "- Tool functions are async and resolve to their text output string, or throw on error (catchable with `try/catch`).",
    "- You can also call `tools.list()` to inspect all Tools or `await tools.call(canonicalName, input)`.",
    "",
    "Available Tools:",
  ];

  const lines: string[] = [...header];
  let totalChars = lines.join("\n").length;
  let omitted = 0;

  for (const bound of boundTools) {
    const inputType = formatSchemaNode(bound.descriptor.inputSchema, 0);

    const param = hasRequiredProperties(bound.descriptor.inputSchema)
      ? `input: ${inputType}`
      : `input?: ${inputType}`;

    const summary = summarizeDescription(bound.descriptor.description);
    const comment = summary === "" ? "" : ` // ${summary}`;
    const line = `- ${bound.callExpression}(${param}): Promise<string>${comment}`;

    if (totalChars + line.length + 1 > MAX_DECLARATION_CHARS) {
      omitted += 1;
      continue;
    }

    lines.push(line);
    totalChars += line.length + 1;
  }

  if (omitted > 0) {
    lines.push(
      `... and ${omitted} more Tools. Call tools.list() inside execute_code to inspect them.`
    );
  }

  return lines.join("\n");
};

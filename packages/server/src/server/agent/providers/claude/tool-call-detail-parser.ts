import { z } from "zod";

import type { ToolCallDetail } from "../../agent-sdk-types.js";
import {
  ToolEditInputSchema,
  ToolEditOutputSchema,
  ToolReadInputSchema,
  ToolReadOutputSchema,
  ToolSearchInputSchema,
  ToolGrepOutputSchema,
  ToolGlobOutputSchema,
  ToolShellInputSchema,
  ToolShellOutputSchema,
  ToolWebFetchInputSchema,
  ToolWebFetchOutputSchema,
  ToolWebSearchOutputSchema,
  ToolWriteInputSchema,
  ToolWriteOutputSchema,
  toEditToolDetail,
  toFetchToolDetail,
  toReadToolDetail,
  toSearchToolDetail,
  toShellToolDetail,
  toWriteToolDetail,
  toolDetailBranchByName,
} from "../tool-call-detail-primitives.js";

const ClaudeGrepOutputSchema = z
  .union([
    ToolGrepOutputSchema,
    z
      .object({ output: z.string() })
      .passthrough()
      .transform(({ output }) => ({ numFiles: 0, filenames: [], content: output })),
  ])
  .nullable();

const ClaudeToolEnvelopeSchema = z
  .object({
    name: z.string().min(1),
    input: z.unknown().nullable(),
    output: z.unknown().nullable(),
  })
  .passthrough();

const ClaudeSpeakToolDetailSchema = z
  .object({
    name: z.literal("speak"),
    input: z
      .union([
        z.string().transform((text) => ({ text })),
        z.object({ text: z.string() }).passthrough(),
      ])
      .nullable(),
    output: z.unknown().nullable(),
  })
  .transform(({ input }) => {
    const text = input?.text?.trim() ?? "";
    if (!text) {
      return undefined;
    }
    return {
      type: "unknown",
      input: text,
      output: null,
    } satisfies ToolCallDetail;
  });

/** One schema per tool name. A tool is checked against its own shape, never against all of them:
 * reading a long transcript maps thousands of calls, and every failed check builds an error. */
const CLAUDE_TOOL_DETAIL_SCHEMAS: ReadonlyMap<
  string,
  z.ZodType<ToolCallDetail | undefined>
> = new Map([
  ...branches(
    ["Bash", "bash", "shell", "exec_command"],
    ToolShellInputSchema,
    ToolShellOutputSchema,
    toShellToolDetail,
  ),
  ...branches(
    ["Read", "read", "read_file", "view_file"],
    ToolReadInputSchema,
    z.unknown(),
    (input, output) => {
      const parsedOutput = ToolReadOutputSchema.safeParse(output);
      return toReadToolDetail(input, parsedOutput.success ? parsedOutput.data : null);
    },
  ),
  ...branches(
    ["Write", "write", "write_file", "create_file"],
    ToolWriteInputSchema,
    ToolWriteOutputSchema,
    toWriteToolDetail,
  ),
  ...branches(
    ["Edit", "MultiEdit", "multi_edit", "edit", "apply_patch", "apply_diff", "str_replace_editor"],
    ToolEditInputSchema,
    ToolEditOutputSchema,
    toEditToolDetail,
  ),
  ...branches(
    ["WebSearch", "web_search"],
    ToolSearchInputSchema,
    ToolWebSearchOutputSchema.nullable(),
    (input, output) => toSearchToolDetail({ input, output, toolName: "web_search" }),
  ),
  ...branches(["search"], ToolSearchInputSchema, z.unknown(), (input) =>
    toSearchToolDetail({ input, toolName: "search" }),
  ),
  ...branches(["Grep", "grep"], ToolSearchInputSchema, ClaudeGrepOutputSchema, (input, output) =>
    toSearchToolDetail({ input, output, toolName: "grep" }),
  ),
  ...branches(
    ["Glob", "glob"],
    ToolSearchInputSchema,
    ToolGlobOutputSchema.nullable(),
    (input, output) => toSearchToolDetail({ input, output, toolName: "glob" }),
  ),
  ...branches(
    ["WebFetch", "web_fetch", "WebFetchTool", "web_fetch_tool", "webfetch"],
    ToolWebFetchInputSchema,
    ToolWebFetchOutputSchema,
    toFetchToolDetail,
  ),
  ...branches(
    ["Skill"],
    z.object({ skill: z.string() }).passthrough(),
    z
      .union([
        z
          .object({ output: z.string() })
          .passthrough()
          .transform((value) => value.output),
        z.string(),
      ])
      .nullable(),
    (input, output) => {
      const skillName = input?.skill;
      if (!skillName) {
        return undefined;
      }
      return {
        type: "plain_text" as const,
        label: skillName,
        icon: "sparkles" as const,
        ...(output ? { text: output } : {}),
      } satisfies ToolCallDetail;
    },
  ),
  ["speak", ClaudeSpeakToolDetailSchema],
]);

function branches<Input extends z.ZodTypeAny, Output extends z.ZodTypeAny>(
  names: readonly string[],
  inputSchema: Input,
  outputSchema: Output,
  mapper: (
    input: z.infer<Input> | null,
    output: z.infer<Output> | null,
  ) => ToolCallDetail | undefined,
): [string, z.ZodType<ToolCallDetail | undefined>][] {
  return names.map((name) => [
    name,
    toolDetailBranchByName(name, inputSchema, outputSchema, mapper),
  ]);
}

export function deriveClaudeToolDetail(
  name: string,
  input: unknown,
  output: unknown,
): ToolCallDetail {
  const pass1 = ClaudeToolEnvelopeSchema.safeParse({
    name,
    input: input ?? null,
    output: output ?? null,
  });
  if (!pass1.success) {
    return {
      type: "unknown",
      input: input ?? null,
      output: output ?? null,
    };
  }

  const pass2 = CLAUDE_TOOL_DETAIL_SCHEMAS.get(pass1.data.name)?.safeParse(pass1.data);
  if (pass2?.success && pass2.data) {
    return pass2.data;
  }

  return {
    type: "unknown",
    input: pass1.data.input,
    output: pass1.data.output,
  };
}

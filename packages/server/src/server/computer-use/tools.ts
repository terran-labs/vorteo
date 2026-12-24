import { z } from "zod";
import { ensureValidJson } from "../json-utils.js";
import type { PaseoToolConfig, PaseoToolResult } from "../agent/tools/types.js";
import type { ExecutionNodeRegistry } from "../nodes/registry.js";
import type { ComputerUseBroker, ComputerUseTargetInfo, ComputerUseThreadScope } from "./broker.js";

export interface RegisterComputerUseToolsOptions {
  registerTool: (
    name: string,
    config: PaseoToolConfig,
    handler: (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Tool inputs are validated by the catalog before execution.
      input: any,
    ) => Promise<PaseoToolResult>,
  ) => void;
  broker: ComputerUseBroker;
  resolveRegistry: () => Pick<
    ExecutionNodeRegistry,
    "listNodes" | "refreshNodesByIds" | "getNode" | "desktopCall"
  > | null;
  resolveScope: () => ComputerUseThreadScope | null;
  pinNodeOnFirstUse?: (
    nodeId: string,
    readFingerprint: () => Promise<string | null>,
  ) => Promise<string>;
}

function formatTargetSummary(target: ComputerUseTargetInfo): string {
  const status = target.ready ? "ready" : `not ready (${target.reason ?? "unavailable"})`;
  let browser = "";
  if (target.ready) {
    browser = target.browserEnabled ? " browser=on" : " browser=off";
  }
  const ctrl = target.activeController
    ? ` activeController=${target.activeController.agentId}`
    : "";
  return `- ${target.name} [target="${target.targetId}", kind=${target.kind}]: ${status}${browser}${ctrl}`;
}

function parseArgumentsInput(
  argumentsObj: Record<string, unknown> | undefined,
  argumentsJson: string | undefined,
): Record<string, unknown> {
  if (argumentsObj && typeof argumentsObj === "object") {
    return argumentsObj;
  }
  if (argumentsJson?.trim()) {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("argumentsJson must decode to a JSON object");
    }
    return parsed as Record<string, unknown>;
  }
  return {};
}

export function registerComputerUseTools(options: RegisterComputerUseToolsOptions): void {
  options.registerTool(
    "computer_targets",
    {
      title: "List Computer Use targets",
      description:
        "List this thread's Computer Use targets (this Host and attached Nodes), their readiness and node browser tools, and whether the owner-only Computer Use toggle is on.",
      inputSchema: {
        refresh: z.boolean().optional().describe("Refresh live Node status."),
      },
    },
    async ({ refresh }) => {
      const scope = options.resolveScope();
      if (!scope) {
        return {
          content: [
            {
              type: "text",
              text: "Computer Use requires a managed Vorteo thread context.",
            },
          ],
          isError: true,
        };
      }
      const targets = await options.broker.listTargets({
        scope,
        registry: options.resolveRegistry(),
        refresh: refresh === true,
      });
      const toggleLine = scope.computerUseEnabled
        ? "Thread Computer Use toggle: ON."
        : "Thread Computer Use toggle: OFF (owner-only; ask the owner to turn on Computer Use in thread controls before calling computer_call).";
      const lines = [toggleLine, ...targets.map(formatTargetSummary)];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: ensureValidJson({
          computerUseEnabled: scope.computerUseEnabled,
          targets,
        }),
      };
    },
  );

  options.registerTool(
    "computer_call",
    {
      title: "Run Computer Use action",
      description:
        "Call an allowed desktop or node-browser driver tool on this Host or an attached opted-in Node (e.g. list_apps, list_windows, get_window_state, click, type_text, browser_prepare, browser_navigate, page). Requires the owner-only Computer Use toggle.",
      inputSchema: {
        target: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('"host", a Node label or a nodeId. Defaults to the primary Node when ready.'),
        tool: z.string().trim().min(1).describe("Driver tool from the target's allowed list."),
        arguments: z.record(z.string(), z.unknown()).optional().describe("Driver tool arguments."),
        argumentsJson: z.string().optional().describe("JSON string instead of arguments."),
      },
    },
    async ({ target, tool, arguments: argsObj, argumentsJson }) => {
      const scope = options.resolveScope();
      if (!scope) {
        return {
          content: [
            {
              type: "text",
              text: "Computer Use requires a managed Vorteo thread context.",
            },
          ],
          isError: true,
        };
      }
      try {
        const parsedArgs = parseArgumentsInput(argsObj, argumentsJson);
        const { target: resolvedTarget, result } = await options.broker.call({
          scope,
          registry: options.resolveRegistry(),
          pinNodeOnFirstUse: options.pinNodeOnFirstUse,
          target,
          tool,
          args: parsedArgs,
        });

        const content: PaseoToolResult["content"] = [];
        const imageMap = new Map(result.images.map((img) => [img.part, img]));
        for (const block of result.response.content ?? []) {
          if (block.type === "text" && typeof block.text === "string") {
            content.push({ type: "text", text: block.text });
          } else if (block.type === "image" && block.part) {
            const img = imageMap.get(block.part);
            if (img) {
              content.push({
                type: "image",
                data: img.data.toString("base64"),
                mimeType: img.mimeType,
              });
            }
          }
        }
        if (content.length === 0) {
          content.push({
            type: "text",
            text: `Completed ${tool} on ${resolvedTarget.name} (${resolvedTarget.targetId}).`,
          });
        }
        return {
          content,
          ...(result.response.isError ? { isError: true } : {}),
          structuredContent: ensureValidJson({
            targetId: resolvedTarget.targetId,
            targetName: resolvedTarget.name,
            tool,
            isError: result.response.isError === true,
            imageCount: result.images.length,
            ...(result.response.structuredContent
              ? { structuredContent: result.response.structuredContent }
              : {}),
          }),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: message }],
          isError: true,
        };
      }
    },
  );

  options.registerTool(
    "computer_stop",
    {
      title: "Stop Computer Use session",
      description:
        "End this thread's Computer Use session and release the desktop controller lock on one target or all it holds.",
      inputSchema: {
        target: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('"host", a Node label or a nodeId. Omit for all.'),
        session: z.string().optional().describe("Driver session ID."),
      },
    },
    async ({ target, session }) => {
      const scope = options.resolveScope();
      if (!scope) {
        return {
          content: [
            { type: "text", text: "Computer Use requires a managed Vorteo thread context." },
          ],
          isError: true,
        };
      }
      try {
        const { stoppedTargets } = await options.broker.stop({
          scope,
          registry: options.resolveRegistry(),
          pinNodeOnFirstUse: options.pinNodeOnFirstUse,
          target,
          session,
        });
        const text =
          stoppedTargets.length > 0
            ? `Stopped Computer Use on: ${stoppedTargets.join(", ")}.`
            : "No active Computer Use session was held by this thread.";
        return {
          content: [{ type: "text", text }],
          structuredContent: ensureValidJson({ stoppedTargets }),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: message }],
          isError: true,
        };
      }
    },
  );
}

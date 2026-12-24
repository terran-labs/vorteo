import {
  ClearArtifactsSchema,
  GetPreviewFeedbackSchema,
  PublishPreviewSchema,
  RemoveArtifactSchema,
} from "@getpaseo/protocol/previews";
import { artifactMarkdownLink, buildArtifactLink } from "@getpaseo/protocol/artifact-link";
import type { PaseoToolDefinition, PaseoToolResult } from "../agent/tools/types.js";
import type { PreviewsService } from "./service.js";

// Keep discovery guidance on the primary tool. Aliases advertise the same
// undecorated validation schemas and use the same handlers.
const publishFields = PublishPreviewSchema.shape;
const PublishArtifactToolSchema = PublishPreviewSchema.extend({
  title: publishFields.title.describe("Title Case name describing what the owner will see."),
  lineage: publishFields.lineage.describe("Reuse this key for new versions."),
  path: publishFields.path.describe("Absolute file or directory path. Required except for url."),
  entry: publishFields.entry.describe("Directory entry file. Defaults to index.html."),
  url: publishFields.url.describe("Verified HTTPS preview link. Required for url."),
  thumbnailPath: publishFields.thumbnailPath.describe("Absolute thumbnail image path for url."),
  variantSet: publishFields.variantSet.describe("Shared key for gallery variants."),
});

function result(value: unknown): PaseoToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

export function createPreviewTools(
  previews: Pick<PreviewsService, "publish" | "feedback" | "removeArtifact" | "clearArtifacts">,
  callerAgentId?: string,
): PaseoToolDefinition[] {
  const publishHandler = async (input: unknown) => {
    if (!callerAgentId?.trim()) throw new Error("An agent-scoped caller identity is required");
    const version = await previews.publish(PublishPreviewSchema.parse(input), callerAgentId);
    const markdown = artifactMarkdownLink(version.title, version.id);
    return result({
      versionId: version.id,
      lineage: version.lineage,
      number: version.number,
      frozen: !version.liveUrl,
      link: buildArtifactLink(version.id),
      markdown,
      next: version.liveUrl
        ? `Shown in the Live Previews section at the top of the Artifacts card and in the global Live Previews sidebar. To point the owner at it, write ${markdown} in your reply; Vorteo opens it in one click. Call remove_artifact if you intentionally destroy this preview.`
        : `The conversation shows it as a tile the owner can open in one click. When your reply refers to it, write ${markdown} so the owner can open it from there too; never give a file path instead. Read the owner's ratings and comments with get_artifact_feedback.`,
    });
  };
  const feedbackHandler = async (input: unknown) => {
    if (!callerAgentId?.trim()) throw new Error("An agent-scoped caller identity is required");
    return result(await previews.feedback(GetPreviewFeedbackSchema.parse(input), callerAgentId));
  };
  return [
    {
      name: "publish_artifact",
      title: "Publish an artifact or live preview for the owner",
      description:
        "Publish a snapshot for owner review or register a verified Tailscale preview in Artifacts. Result includes a markdown link to include when referring to it. Publishing grants no delivery authority.",
      inputSchema: PublishArtifactToolSchema,
      handler: publishHandler,
    },
    {
      name: "remove_artifact",
      title: "Remove an artifact or destroyed live preview",
      description:
        "Remove an artifact by version or lineage, or retire a live preview by URL or lineage.",
      inputSchema: RemoveArtifactSchema,
      handler: async (input) => {
        if (!callerAgentId?.trim()) throw new Error("An agent-scoped caller identity is required");
        return result(
          await previews.removeArtifact(RemoveArtifactSchema.parse(input), callerAgentId),
        );
      },
    },
    {
      name: "clear_artifacts",
      title: "Clear outdated artifacts",
      description: "Clear stale artifacts from this thread or workspace.",
      inputSchema: ClearArtifactsSchema,
      handler: async (input) => {
        if (!callerAgentId?.trim()) throw new Error("An agent-scoped caller identity is required");
        return result(
          await previews.clearArtifacts(ClearArtifactsSchema.parse(input), callerAgentId),
        );
      },
    },
    {
      name: "get_artifact_feedback",
      title: "Read the owner's artifact ratings and comments",
      description: "Read workspace artifact ratings and comments. Filter by lineage or versionId.",
      inputSchema: GetPreviewFeedbackSchema,
      handler: feedbackHandler,
    },
    // Backwards-compatible aliases for in-flight threads and existing skills.
    {
      name: "publish_preview",
      title: "Publish an artifact or live preview (alias of publish_artifact)",
      description: "Alias of publish_artifact.",
      inputSchema: PublishPreviewSchema,
      handler: publishHandler,
    },
    {
      name: "get_preview_feedback",
      title: "Read artifact ratings and comments (alias of get_artifact_feedback)",
      description: "Alias of get_artifact_feedback.",
      inputSchema: GetPreviewFeedbackSchema,
      handler: feedbackHandler,
    },
  ];
}

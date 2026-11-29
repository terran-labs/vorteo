import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  factoryLeanDeliveryRecipeApprove,
  factoryLeanDeliveryRecipeInspect,
} from "@getpaseo/server/factory-lean";
import type { createDeliveryRecipeGrantStore } from "./delivery-recipe-grant.js";

type ApprovalInput = ReturnType<typeof factoryLeanDeliveryRecipeApprove.input.parse>;
type InspectResult = Extract<
  ReturnType<typeof factoryLeanDeliveryRecipeInspect.output.parse>,
  { preview: unknown }
>;
type ReviewedRecipe = Omit<InspectResult["preview"], "expectedGrantId">;
type Store = ReturnType<typeof createDeliveryRecipeGrantStore>;
interface ApprovalReview {
  installationId: string;
  projectRoot: string;
  review: ReviewedRecipe;
}

export function createDeliveryRecipeApproval(options: {
  store: Store;
  readCurrent(projectId: string): Promise<ApprovalReview | null>;
  stillCurrent(projectId: string, approval: ApprovalReview): Promise<boolean>;
  now(): Date;
}) {
  const unavailable = { refused: "A current recipe on the verified primary Host is required." };
  const changed = {
    refused: "The recipe, Host custody or prior approval changed. Inspect it again.",
  };
  return {
    async inspect(projectId: string) {
      const current = await options.readCurrent(projectId);
      if (!current) return unavailable;
      const grant = await options.store.read(projectId);
      if (grant && grant.installationId !== current.installationId) return unavailable;
      return { preview: { ...current.review, expectedGrantId: grant?.grant.id ?? null } };
    },
    async approve(input: ApprovalInput, verifyOwner: () => Promise<void>) {
      let prepared: Awaited<ReturnType<typeof options.readCurrent>> = null;
      const grant = await options.store.compareAndSet(
        input.projectId,
        input.expectedGrantId,
        async () => {
          const current = await options.readCurrent(input.projectId);
          if (!current || !isDeepStrictEqual(current.review.binding, input.binding)) return null;
          const prior = await options.store.read(input.projectId);
          if (prior && prior.installationId !== current.installationId) return null;
          const priorRevisions = prior?.priorRevisions ?? [];
          const preceding = prior?.grant.revision;
          const lineage =
            preceding && preceding !== current.review.binding.revision
              ? [...new Set([...priorRevisions, preceding])]
              : priorRevisions;
          if (lineage.length > 128) return null;
          prepared = current;
          return {
            version: 1,
            projectId: input.projectId,
            installationId: current.installationId,
            priorRevisions: lineage,
            grant: {
              ...current.review.binding,
              id: randomUUID(),
              approvedAt: options.now().toISOString(),
            },
          };
        },
        async () => {
          if (!prepared || !(await options.stillCurrent(input.projectId, prepared))) return false;
          await verifyOwner();
          return true;
        },
      );
      return grant ? { grant } : changed;
    },
  };
}

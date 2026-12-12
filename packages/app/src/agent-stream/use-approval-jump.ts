import type { PendingPermission } from "@/types/shared";
import { useEffect, type RefObject } from "react";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  useConversationTargetStore,
  type ConversationTarget,
} from "@/open-questions/conversation-target";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import type { StreamViewportHandle } from "./strategy";
import { USER_SCROLL_EVENTS } from "./use-jump-to-position";

// Keep the target until the live end and the requested card are both mounted. A tail
// response from an abandoned jump must never replace a newer question's history window.
export function useApprovalJump({
  target,
  active,
  detached,
  lastPermission,
  viewportRef,
  onLanded,
  onError,
}: {
  target: ConversationTarget | null;
  active: boolean;
  detached: boolean;
  lastPermission: PendingPermission | undefined;
  viewportRef: RefObject<StreamViewportHandle | null>;
  onLanded: (id: string) => void;
  onError: () => void;
}) {
  const lastId = lastPermission?.request.id;
  const reportError = useStableEvent(onError);
  const cancel = useStableEvent(() => {
    if (active && target?.kind === "permission") {
      useConversationTargetStore.getState().clear(target.requestId);
    }
  });
  useEffect(() => {
    if (!active || target?.kind !== "permission") return;
    const { requestId, serverId, agentId, id } = target;
    const store = useConversationTargetStore;
    let abandoned = false;
    const current = () => !abandoned && store.getState().target?.requestId === requestId;
    if (!current()) return;
    if (!detached && lastId === id && viewportRef.current) {
      viewportRef.current.scrollToBottom("jump-to-bottom");
      onLanded(id);
      store.getState().clear(requestId);
      return;
    }
    if (detached) {
      void getHostRuntimeStore()
        .fetchAgentTimeline(serverId, agentId, planTimelineTailFetch(), current)
        .catch(() => {
          if (!current()) return;
          cancel();
          reportError();
        });
    }
    const events =
      typeof window !== "undefined" && typeof window.addEventListener === "function"
        ? window
        : null;
    for (const name of USER_SCROLL_EVENTS)
      events?.addEventListener(name, cancel, { capture: true, passive: true });
    return () => {
      abandoned = true;
      for (const name of USER_SCROLL_EVENTS)
        events?.removeEventListener(name, cancel, { capture: true });
    };
  }, [target, active, detached, lastId, viewportRef, onLanded, reportError, cancel]);
  return cancel;
}

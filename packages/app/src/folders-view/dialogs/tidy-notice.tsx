import { useCallback, useMemo } from "react";
import { i18n } from "@/i18n/i18next";
import {
  useFolderSidebarRequest,
  useFolderTidyNoticeState,
  useTidyNoticeDismissal,
} from "@/folders-view/list/folder-requests";
import { usePublishPromptRow, type PromptRow } from "@/open-questions/prompt-rows";
import { TIDY_NOT_NOW, TIDY_NOW } from "./words";

/**
 * Lists the active folder sidebar's tidy prompt in Questions. While tidy waits for a computer to
 * come online it lists nothing: the tidy dialog says what it waits for.
 */
export function FolderTidyMaintenanceNotice() {
  const count = useFolderTidyNoticeState((state) => state.count);
  const openRequest = useFolderSidebarRequest((state) => state.open);
  const dismiss = useTidyNoticeDismissal((state) => state.dismiss);
  const handleTidy = useCallback(() => openRequest({ kind: "tidy" }), [openRequest]);
  const row = useMemo<PromptRow | null>(
    () =>
      count > 0
        ? {
            key: "prompt:tidy-folders",
            // One standing suggestion: another folder to tidy does not make it news.
            stamp: "tidy",
            tag: i18n.t("sidebar.questions.prompts.tidyTag"),
            line: i18n.t("sidebar.questions.prompts.tidy", { count }),
            detail: i18n.t("sidebar.questions.prompts.tidyDetail", { count }),
            openLabel: TIDY_NOW,
            onOpen: handleTidy,
            dismissLabel: TIDY_NOT_NOW,
            onDismiss: dismiss,
          }
        : null,
    [count, dismiss, handleTidy],
  );
  usePublishPromptRow(row);
  return null;
}

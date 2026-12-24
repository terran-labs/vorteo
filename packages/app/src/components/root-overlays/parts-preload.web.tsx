import { useEffect } from "react";
import { FileEditorView, FileSourceView } from "@/file-panels/source/source-views.web";
import { TerminalPane } from "@/panels/terminal-pane-body.web";
import { isLiveDevPage } from "@/utils/web-build-metadata";

/** The page's own first load, its list and its open conversation come first. */
const START_DELAY_MS = 4_000;

/** What people open most, in that order. Opening one before its turn loads it as before. */
const PARTS: readonly (() => Promise<unknown>)[] = [
  TerminalPane.preload,
  FileSourceView.preload,
  FileEditorView.preload,
  () => import("@/command-center/command-center"),
];

async function loadParts(isStopped: () => boolean): Promise<void> {
  for (const load of PARTS) {
    await whenIdle();
    if (isStopped()) return;
    // A failed download changes nothing: opening the part asks again and shows its own error.
    await load().catch(() => {});
  }
}

function whenIdle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(() => resolve(), { timeout: 5_000 });
    } else {
      setTimeout(resolve, 200);
    }
  });
}

/**
 * In Live dev mode, fetches the separately loaded parts once the page has settled. Expo's
 * development client reloads the whole page when a part arrives after its connection to the dev
 * server was lost, so a part fetched now can no longer cause that on a later press.
 *
 * The same rule applies to this fetch. A hidden tab may lose its connection unnoticed, so the
 * fetch ends for good once the tab was hidden. A dev server that restarts during these first
 * seconds can still cause one reload.
 */
export function PartsPreload() {
  useEffect(() => {
    if (!isLiveDevPage() || document.visibilityState === "hidden") return;
    let stopped = false;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", stop);
    };
    const timer = setTimeout(() => void loadParts(() => stopped), START_DELAY_MS);
    document.addEventListener("visibilitychange", stop);
    return stop;
  }, []);
  return null;
}

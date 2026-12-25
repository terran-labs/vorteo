import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { usePublishPromptRow, type PromptRow } from "@/open-questions/prompt-rows";
import { resolveLiveRevision } from "@/utils/live-revision";
import {
  interfaceIdentityKey,
  isInterfaceBehind,
  isStaticInterfaceScript,
  servedInterfaceIdentity,
  suspectInterface,
  type InterfaceIdentity,
  type InterfaceSuspicion,
} from "./stale-interface";

/** A visible tab asks this often; the answer is one small page from its own origin. */
const CHECK_INTERVAL_MS = 60_000;
/**
 * A change must still be there this long after it was first seen before the tab says anything.
 * A healthy Live dev tab receives a new revision through Fast Refresh moments after the
 * coordinator starts serving it.
 */
const CONFIRM_DELAY_MS = 20_000;

/**
 * The interface this tab is running. Read on every check, never cached: Fast Refresh replaces
 * the live revision in a connected tab, which is exactly what keeps that tab current.
 */
function loadedInterfaceIdentity(): InterfaceIdentity | null {
  const entries: string[] = [];
  for (const script of Array.from(document.scripts)) {
    if (!script.src) continue;
    const url = new URL(script.src, location.href);
    if (url.origin === location.origin && isStaticInterfaceScript(url.pathname))
      entries.push(url.pathname);
  }
  // Published scripts win, so a revision record baked into an export cannot pose as live.
  if (entries.length > 0) return { kind: "static", entries };
  const head = resolveLiveRevision()?.head;
  return head ? { kind: "live", head } : null;
}

/** What a reload would load, or null when the answer cannot be compared. */
async function fetchServedIdentity(signal: AbortSignal): Promise<InterfaceIdentity | null> {
  const response = await fetch(`${location.origin}/`, {
    headers: { Accept: "text/html" },
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return null;
  return servedInterfaceIdentity(await response.text());
}

/**
 * Names the served interface once it has differed from this tab for the whole confirmation delay.
 * An unreachable installation or an unreadable page changes nothing; a matching page clears it.
 */
function useChangedInterface(): string | null {
  const [changed, setChanged] = useState<string | null>(null);
  useEffect(() => {
    if (!/^https?:$/.test(location.protocol)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let suspicion: InterfaceSuspicion | null = null;
    let checking = false;

    /** Returns how long to wait before asking again. */
    async function compare(): Promise<number> {
      const served = await fetchServedIdentity(controller.signal);
      if (!served || controller.signal.aborted) return CHECK_INTERVAL_MS;
      if (!isInterfaceBehind(loadedInterfaceIdentity(), served)) {
        suspicion = null;
        setChanged(null);
        return CHECK_INTERVAL_MS;
      }
      const key = interfaceIdentityKey(served);
      const seen = suspectInterface(suspicion, key, Date.now(), CONFIRM_DELAY_MS);
      suspicion = seen.suspicion;
      // Too soon to say, as when the tab was hidden and shown again: finish the wait first.
      if (seen.waitMs > 0) return seen.waitMs;
      setChanged(key);
      return CHECK_INTERVAL_MS;
    }

    async function check() {
      if (checking || controller.signal.aborted) return;
      checking = true;
      clearTimeout(timer);
      let delay = CHECK_INTERVAL_MS;
      try {
        if (document.visibilityState === "visible") delay = await compare();
      } catch {
        // Offline or mid-restart: ask again when the installation answers.
      }
      checking = false;
      if (!controller.signal.aborted) timer = setTimeout(check, delay);
    }

    // A tab left in the background for days is asked about the moment it is looked at again.
    const onVisibility = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisibility);
    timer = setTimeout(check, CHECK_INTERVAL_MS);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  return changed;
}

function reloadTab() {
  location.reload();
}

/**
 * Offers a reload when the installation now serves a different interface from the one this tab
 * loaded. It never reloads by itself: the owner may be in the middle of a draft.
 */
export function StaleInterfaceNotice() {
  const { t } = useTranslation();
  const changed = useChangedInterface();
  // Not stored: a dismissal lasts until the served interface changes again.
  const [dismissed, setDismissed] = useState<string | null>(null);
  const row = useMemo<PromptRow | null>(
    () =>
      changed && changed !== dismissed
        ? {
            key: "stale-interface",
            stamp: changed,
            tag: t("sidebar.questions.prompts.appTag"),
            line: t("staleInterface.title"),
            detail: t("staleInterface.description"),
            urgent: true,
            openLabel: t("staleInterface.reload"),
            onOpen: reloadTab,
            dismissLabel: t("sidebar.questions.prompts.dismiss"),
            onDismiss: () => setDismissed(changed),
          }
        : null,
    [changed, dismissed, t],
  );
  usePublishPromptRow(row);
  return null;
}

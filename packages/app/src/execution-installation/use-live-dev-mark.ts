import { useMemo, useState, useSyncExternalStore } from "react";
import { isDemoSession } from "@/demo/mode";
import { useInstallationSystemModel } from "./panel";
import { readLiveDevDocument } from "./live-dev-document";
import { resolveLiveDevMark, type LiveDevMark } from "./live-dev-mark";

const subscribeToNothing = () => () => {};

/** The Live dev mark for a sidebar that shows it; null outside Live dev and in the demo. */
export function useLiveDevMark(): LiveDevMark | null {
  const model = useInstallationSystemModel();
  const [page] = useState(readLiveDevDocument);
  const subscribe = model?.subscribe ?? subscribeToNothing;
  // Two narrow reads: the model also changes with every step of an installation.
  const readLiveDev = () => model?.getState().liveDev ?? null;
  const readError = () => model?.getState().liveDevError ?? null;
  const liveDev = useSyncExternalStore(subscribe, readLiveDev, readLiveDev);
  const error = useSyncExternalStore(subscribe, readError, readError);
  return useMemo(
    () => (isDemoSession() ? null : resolveLiveDevMark(page, liveDev, error)),
    [page, liveDev, error],
  );
}

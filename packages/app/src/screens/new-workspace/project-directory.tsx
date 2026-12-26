import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ProjectDirectoryBrowser } from "@/components/project-directory-browser";

export function useNewWorkspaceProjectDirectory() {
  const [request, setRequest] = useState<{ client: DaemonClient; title: string } | null>(null);
  const pending = useRef<((directory: string | null) => void) | null>(null);
  const choose = useCallback((directory: string | null) => {
    pending.current?.(directory);
    pending.current = null;
    setRequest(null);
  }, []);
  const cancel = useCallback(() => choose(null), [choose]);
  useEffect(() => () => pending.current?.(null), []);
  /** Asks for a directory on one daemon; null when the sheet is closed without a choice. */
  const browse = useCallback(
    (client: DaemonClient, title: string) =>
      new Promise<string | null>((resolveChoice) => {
        pending.current?.(null);
        pending.current = resolveChoice;
        setRequest({ client, title });
      }),
    [],
  );
  const header = useMemo(() => ({ title: request?.title ?? "" }), [request?.title]);
  return {
    browse,
    sheet: request ? (
      <AdaptiveModalSheet compactFullScreen visible header={header} onClose={cancel}>
        <ProjectDirectoryBrowser client={request.client} onSelect={choose} />
      </AdaptiveModalSheet>
    ) : null,
  };
}

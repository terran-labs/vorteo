import { useCallback, useMemo, useEffect, useRef, useState, type ReactNode } from "react";
import { usePreviewsHttpBase } from "@/previews/use-previews";
import { useSessionStore } from "@/stores/session-store";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import { useFileDownload } from "@/hooks/use-file-download";
import { ClipPlayer } from "./clip-player.web";

interface Props {
  path: string;
  root?: string;
  serverId: string;
  mime: string;
  title?: ReactNode;
}

export function WorkspaceClip({ path, root, serverId, mime, title }: Props) {
  const base = usePreviewsHttpBase(serverId);
  const client = useSessionStore((state) => state.sessions[serverId]?.client);
  const target = useMemo(
    () => resolveFilePreviewReadTarget({ path, workspaceRoot: root }),
    [path, root],
  );
  const name = path.split(/[\\/]/).pop() || path;
  const save = useFileDownload({ serverId, workspaceRoot: target?.cwd ?? "" });
  const download = useCallback(() => {
    if (target) save({ path: target.path, fileName: name });
  }, [target, save, name]);
  const container = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [requested, setRequested] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState<{ uri?: string; error?: string; waiting?: boolean }>({});
  useEffect(() => {
    if (!container.current || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible && !requested) return;
    let active = true;
    let objectUrl: string | undefined;
    const abortController = new AbortController();
    async function load() {
      if (!client || !target) throw new Error("Connect to the host to load this clip.");
      const ticket = await client.requestDownloadToken(target.cwd, target.path);
      if (!active) return;
      if (ticket.error) throw new Error(ticket.error);
      if (base && ticket.playbackToken) {
        const url = new URL("/api/files/download", base);
        url.searchParams.set("playback", "1");
        url.searchParams.set("token", ticket.playbackToken);
        setSource({ uri: url.href });
        return;
      }
      // Older or non-HTTP hosts can deliver bytes on the existing authenticated session. Keep
      // small preview clips automatic; larger transfers begin only on a user gesture.
      if (!requested && (ticket.size ?? Infinity) > 2 * 1024 * 1024) {
        setSource({ waiting: true });
        return;
      }
      const chunks: BlobPart[] = [];
      await client.streamFile(target.cwd, target.path, {
        signal: abortController.signal,
        timeout: 0,
        onChunk: (chunk) => {
          chunks.push(chunk as unknown as BlobPart);
        },
      });
      if (!active) return;
      const blob = new Blob(chunks, { type: mime });
      chunks.length = 0;
      objectUrl = URL.createObjectURL(blob);
      setSource({ uri: objectUrl });
    }
    setSource({});
    void load().catch((err: unknown) => {
      if (active) setSource({ error: err instanceof Error ? err.message : "Clip unavailable" });
    });
    return () => {
      active = false;
      abortController.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attempt, base, client, mime, target, requested, visible]);
  const retry = useCallback(() => {
    setRequested(true);
    setAttempt((n) => n + 1);
  }, []);
  return (
    <span ref={container} className="v-clip-slot">
      <ClipPlayer
        key={source.uri ?? attempt}
        uri={source.uri ?? ""}
        mime={mime}
        label={path.split("/").pop() || path}
        title={title}
        fileName={name}
        onDownload={source.uri?.startsWith("blob:") ? undefined : download}
        error={source.error}
        waiting={source.waiting}
        onRetry={retry}
        autoPlay={requested}
      />
    </span>
  );
}

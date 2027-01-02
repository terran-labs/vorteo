import type { PreviewGallery, PreviewVersion } from "@getpaseo/protocol/previews";
import { ExternalLink, Maximize2 } from "lucide-react-native";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  AttachmentLightbox,
  type ImageLightboxSource,
  type LightboxImage,
} from "@/components/attachment-lightbox";
import type { StreamLayoutItem } from "@/agent-stream/layout";
import { imageRuns } from "./image-runs";
import { PublishedImages } from "./published-images";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useReportActionError } from "@/hooks/use-action-error";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useSessionStore } from "@/stores/session-store";
import { ArtifactLinkContext } from "./artifact-link-context";
import { thumbnailUrl, groupByLineage, requireArtifactVersion, type PreviewLineage } from "./model";
import { kindLabel, PreviewThumb } from "./parts";
import { useArtifactReview } from "./use-artifact-review";
import {
  usePreviewsActions,
  usePreviewsGallery,
  usePreviewsHttpBase,
  usePreviewsSupported,
} from "./use-previews";
import { SNAPSHOT_FRAME_AVAILABLE } from "./snapshot-frame";
import { PreviewZoom } from "./zoom";

/** What the conversation's tiles read: the thread's gallery and stable ways to open a version. */
interface ThreadArtifacts {
  gallery: PreviewGallery | undefined;
  httpBase: string | null;
  canAct: boolean;
  openLink: (versionId: string) => void;
  expand: (uri: string, gallery: LightboxImage[]) => void;
  openOriginal: (source: string) => void;
  enlarge: (version: PreviewVersion) => void;
}

const ThreadArtifactsContext = createContext<ThreadArtifacts | null>(null);

const Runs = createContext<ReturnType<typeof imageRuns> | null>(null);

export function ImageRunsProvider({
  history,
  live,
  children,
}: {
  history: StreamLayoutItem[];
  live: StreamLayoutItem[];
  children: ReactNode;
}) {
  const artifacts = useContext(ThreadArtifactsContext);
  const versions = artifacts?.httpBase ? artifacts.gallery?.versions : undefined;
  const groups = useMemo(
    () => (versions ? imageRuns(history, live, versions) : null),
    [history, live, versions],
  );
  return <Runs.Provider value={groups}>{children}</Runs.Provider>;
}

/** The enlarged artifact, by key, so its versions and ratings follow the live gallery. */
interface ZoomTarget {
  lineage: string;
  workspaceId: string | undefined;
  versionId: string;
}

function lineageOf(gallery: PreviewGallery, target: ZoomTarget): PreviewLineage | null {
  const versions = gallery.versions.filter(
    (version) => version.lineage === target.lineage && version.workspaceId === target.workspaceId,
  );
  return groupByLineage(versions)[0] ?? null;
}

/**
 * Gives one thread's conversation its artifact tiles and links. It reads the same
 * workspace-scoped gallery the Artifacts card shows, so a tile or link can only open what the
 * card could. Direct connections can display saved pages inline and pair a browser on demand.
 */
export function ArtifactLinkProvider({
  serverId,
  agentId,
  lazy = false,
  children,
}: {
  serverId: string | null | undefined;
  agentId: string;
  /**
   * For surfaces that list many threads, such as Open questions: no gallery query, review read
   * or change subscription until the first link is opened.
   */
  lazy?: boolean;
  children: ReactNode;
}) {
  if (!serverId) return children;
  return (
    <ThreadArtifactsProvider
      key={`${serverId}:${agentId}`}
      serverId={serverId}
      agentId={agentId}
      lazy={lazy}
    >
      {children}
    </ThreadArtifactsProvider>
  );
}

function ThreadArtifactsProvider({
  serverId,
  agentId,
  lazy,
  children,
}: {
  serverId: string;
  agentId: string;
  lazy: boolean;
  children: ReactNode;
}) {
  const supported = usePreviewsSupported(serverId);
  const [activated, setActivated] = useState(!lazy);
  const { data: gallery } = usePreviewsGallery(serverId, agentId, supported && activated);
  const openAttemptRef = useRef(0);
  useEffect(
    () => () => {
      openAttemptRef.current += 1;
    },
    [],
  );
  const agentWorkspaceId = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agentDetails.get(agentId) ?? session?.agents.get(agentId);
    return agent?.workspaceId;
  });
  const workspaceId = gallery?.versions[0]?.workspaceId ?? agentWorkspaceId;
  const { markSeen } = useArtifactReview({ serverId, agentId, workspaceId, gallery });
  const httpBase = usePreviewsHttpBase(serverId);
  const actions = usePreviewsActions(serverId, agentId, httpBase);
  const reportError = useReportActionError();
  const [zoom, setZoom] = useState<ZoomTarget | null>(null);
  const zoomLineage = useMemo(
    () => (zoom && gallery ? lineageOf(gallery, zoom) : null),
    [gallery, zoom],
  );
  // Clear zoom when its lineage disappears so a later publish under the same key never pops open.
  useEffect(() => {
    if (zoom && gallery && !zoomLineage) setZoom(null);
  }, [gallery, zoom, zoomLineage]);
  const markVersionSeen = useStableEvent((version: PreviewVersion) => {
    if (version.kind !== "url") markSeen(version.id);
  });
  const openInBrowser = useStableEvent((versionId: string) => {
    actions.openInBrowser(versionId, markVersionSeen);
  });
  const zoomActions = useMemo(() => ({ ...actions, openInBrowser }), [actions, openInBrowser]);
  const [image, setImage] = useState<ImageLightboxSource | null>(null);
  const closeImage = useCallback(() => setImage(null), []);
  const imageVersion = useStableEvent(
    (uri: string) =>
      httpBase &&
      gallery?.versions.find((v) => v.kind === "image" && thumbnailUrl(httpBase, v.id) === uri),
  );
  const openOriginal = useStableEvent((uri: string) => {
    const version = imageVersion(uri);
    if (version) openInBrowser(version.id);
  });
  const expand = useStableEvent((uri: string, images: LightboxImage[]) => {
    const version = imageVersion(uri);
    if (version) markVersionSeen(version);
    setImage({ type: "uri", uri, gallery: images });
  });
  const enlarge = useStableEvent((version: PreviewVersion) => {
    markVersionSeen(version);
    setZoom({ lineage: version.lineage, workspaceId: version.workspaceId, versionId: version.id });
  });
  const openInPlace = useStableEvent((version: PreviewVersion) => {
    if (version.kind === "image" && version.hasThumbnail && httpBase) {
      const uri = thumbnailUrl(httpBase, version.id);
      markVersionSeen(version);
      setImage({ type: "uri", uri, gallery: [{ uri, fileName: version.entry || version.title }] });
      return true;
    }
    if (version.kind === "model") {
      enlarge(version);
      return true;
    }
    if (!isPage(version)) return false;
    enlarge(version);
    return true;
  });
  const openLink = useStableEvent(async (versionId: string) => {
    const attempt = (openAttemptRef.current += 1);
    setActivated(true);
    const cached = gallery?.versions.find((version) => version.id === versionId);
    // Live service links are never embedded: they open in the browser like any other link.
    const embedded =
      cached && (cached.kind === "image" || cached.kind === "model" || isPage(cached));
    if (httpBase && !embedded) {
      actions.openInBrowser(versionId, markVersionSeen, openInPlace);
      return;
    }
    // Avoid opening a blank browser tab for known pages. Verify the exact version first.
    if (!supported || !actions.canAct) {
      if (cached) return enlarge(cached);
      reportError(new Error("Reconnect to this host to look up the artifact."));
      return;
    }
    try {
      // Fetch directly instead of awaiting observer.refetch({ throwOnError: true }): shared
      // query invalidations or overlapping clicks can cancel TanStack Query's retryer with
      // CancelledError even though the daemon call itself succeeded.
      const data = await actions.fetchGallery();
      if (attempt !== openAttemptRef.current) return;
      const version = requireArtifactVersion(data, versionId);
      if (!openInPlace(version)) enlarge(version);
    } catch (error) {
      if (attempt !== openAttemptRef.current) return;
      reportError(error);
    }
  });
  const closeZoom = useCallback(() => setZoom(null), []);
  const value = useMemo<ThreadArtifacts>(
    () => ({ gallery, httpBase, canAct: actions.canAct, openLink, enlarge, expand, openOriginal }),
    [actions.canAct, enlarge, gallery, httpBase, openLink, expand, openOriginal],
  );
  return (
    <ArtifactLinkContext.Provider value={openLink}>
      <ThreadArtifactsContext.Provider value={value}>
        {children}
        {image && <AttachmentLightbox source={image} onClose={closeImage} />}
        {zoom && zoomLineage ? (
          <PreviewZoom
            serverId={serverId}
            agentId={agentId}
            lineage={zoomLineage}
            initialVersionId={zoom.versionId}
            httpBase={httpBase}
            actions={zoomActions}
            onViewVersion={markVersionSeen}
            onClose={closeZoom}
          />
        ) : null}
      </ThreadArtifactsContext.Provider>
    </ArtifactLinkContext.Provider>
  );
}

/**
 * The tile drawn where an agent published an artifact. Falls back to the plain tool row
 * outside a thread's conversation, while the gallery loads, or when the version was removed
 * or is outside this workspace.
 */
export function InlineArtifactTile({
  rowId,
  versionId,
  children,
}: {
  rowId: string;
  versionId: string;
  children?: ReactNode;
}) {
  const artifacts = useContext(ThreadArtifactsContext);
  const run = useContext(Runs)?.get(rowId);
  const version = artifacts?.gallery?.versions.find((candidate) => candidate.id === versionId);
  if (!artifacts || !version) return children ?? null;
  if (version.kind === "image" && version.hasThumbnail && artifacts.httpBase) {
    if (run === null) return null;
    return (
      <PublishedImages
        versions={run ?? [version]}
        base={artifacts.httpBase}
        expand={artifacts.expand}
        openOriginal={artifacts.openOriginal}
      />
    );
  }
  return <ArtifactTileView version={version} artifacts={artifacts} />;
}

function ArtifactTileView({
  version,
  artifacts,
}: {
  version: PreviewVersion;
  artifacts: ThreadArtifacts;
}) {
  const { httpBase, canAct, openLink, enlarge } = artifacts;
  const open = useCallback(() => openLink(version.id), [openLink, version.id]);
  const enlargeThis = useCallback(() => enlarge(version), [enlarge, version]);
  const direct = httpBase !== null;
  return (
    <View style={styles.container} testID={`inline-artifact-${version.id}`}>
      <PressHighlight
        onPress={direct ? open : enlargeThis}
        accessibilityRole="button"
        accessibilityLabel={direct ? `Open ${version.title}` : `Enlarge ${version.title}`}
        style={styles.thumbButton}
      >
        <PreviewThumb version={version} httpBase={httpBase} style={styles.thumb} />
      </PressHighlight>
      <View style={styles.body}>
        <Text style={styles.title} numberOfLines={2}>
          {version.title}
        </Text>
        <Text style={styles.meta} numberOfLines={1}>
          {`${kindLabel(version.kind)} · v${version.number}`}
        </Text>
        <View style={styles.actions}>
          <Button
            variant="default"
            size="sm"
            leftIcon={isPage(version) ? Maximize2 : ExternalLink}
            disabled={!direct || !canAct}
            onPress={open}
            testID="inline-artifact-open"
          >
            Open
          </Button>
          {direct && isPage(version) ? null : (
            <Button
              variant="outline"
              size="sm"
              leftIcon={Maximize2}
              onPress={enlargeThis}
              testID="inline-artifact-enlarge"
            >
              Enlarge
            </Button>
          )}
        </View>
        {direct ? null : (
          <Text style={styles.note}>
            Opening the page needs a direct connection to this computer. Enlarge shows what this
            connection can.
          </Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flexDirection: "row",
    gap: theme.spacing[3],
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    backgroundColor: theme.colors.surface1,
    marginVertical: theme.spacing[1.5],
    alignSelf: "flex-start",
    maxWidth: 560,
    width: "100%",
  },
  thumbButton: {
    width: 160,
    borderRadius: theme.borderRadius.sm,
    overflow: "hidden",
  },
  thumb: {
    width: 160,
    aspectRatio: 16 / 10,
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  meta: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    marginTop: theme.spacing[1],
  },
  note: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));

function isPage(version: PreviewVersion) {
  return SNAPSHOT_FRAME_AVAILABLE && (version.kind === "web" || version.kind === "deck");
}

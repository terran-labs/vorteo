import type { PreviewAnnotation, PreviewVersion } from "@getpaseo/protocol/previews";
import { MoreHorizontal, Columns2, ExternalLink, Maximize2, Trash2 } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, FULL_SHEET_SNAP_POINTS } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useReportActionError } from "@/hooks/use-action-error";
import { formatTimeAgo } from "@/utils/time";
import { canFullscreen, enterFullscreen } from "./fullscreen";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { Model3dViewer } from "@/components/model-3d-viewer";
import {
  annotationLocation,
  modelSnapshotUrl,
  thumbnailUrl,
  snapshotUrl,
  type PreviewLineage,
} from "./model";
import { LivePreviewStatus, useLivePreview } from "./live-preview";
import { kindLabel, PreviewThumb, StarRating } from "./parts";
import { SNAPSHOT_FRAME_AVAILABLE, SnapshotFrame } from "./snapshot-frame";
import { useOpenPreviewInSplit } from "./open-in-split";
import { PreviewWindow } from "./preview-window";
import type { PreviewsActions } from "./use-previews";

/** One artifact, large, with its versions, comments and the owner's controls. */
export function PreviewZoom({
  serverId,
  agentId,
  lineage,
  initialVersionId,
  httpBase,
  actions,
  onViewVersion,
  onClose,
}: {
  serverId: string;
  /** The thread whose gallery lists this artifact. Without it the page cannot move to a tab. */
  agentId?: string;
  lineage: PreviewLineage;
  /** The version to show first; the newest when absent. */
  initialVersionId?: string;
  httpBase: string | null;
  actions: PreviewsActions;
  /** Called when the owner views a version (initial open or switching versions). */
  onViewVersion?: (version: PreviewVersion) => void;
  onClose: () => void;
}) {
  const compact = useIsCompactFormFactor();
  const reportError = useReportActionError();
  const [selectedId, setSelectedId] = useState(initialVersionId ?? lineage.newest.id);
  const [compareId, setCompareId] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const stageRef = useRef<View>(null);

  // Removed versions fall back to the newest one that is left.
  const selected = lineage.versions.find((v) => v.id === selectedId) ?? lineage.newest;
  useEffect(() => {
    onViewVersion?.(selected);
  }, [onViewVersion, selected]);
  const others = useMemo(
    () => lineage.versions.filter((v) => v.id !== selected.id),
    [lineage.versions, selected.id],
  );
  const compare = comparing
    ? (others.find((version) => version.id === compareId) ?? others[0])
    : undefined;
  const fullscreenSupported = SNAPSHOT_FRAME_AVAILABLE && canFullscreen();
  const goFullscreen = useCallback(() => {
    if (!fullscreenSupported) {
      setExpanded((value) => !value);
      return;
    }
    enterFullscreen(stageRef.current).catch(reportError);
  }, [fullscreenSupported, reportError]);
  const toggleCompare = useCallback(() => {
    setComparing((value) => !value);
    setCompareId((current) => current ?? others[0]?.id ?? null);
  }, [others]);
  const openInBrowser = useCallback(
    () => actions.openInBrowser(selected.id),
    [actions, selected.id],
  );
  const live = useLivePreview(serverId, selected);
  const openInSplit = useOpenPreviewInSplit(agentId);
  const split = useCallback(() => {
    openInSplit?.(selected);
    onClose();
  }, [onClose, openInSplit, selected]);

  const header = useMemo(
    () => ({
      title: selected.title,
      subtitle: `Version ${selected.number} · ${kindLabel(selected.kind)}`,
    }),
    [selected.kind, selected.number, selected.title],
  );

  const immersive = canShowPage(selected, httpBase);
  const review = useMemo(
    () => (
      <VersionReview
        selected={selected}
        actions={actions}
        lineage={lineage}
        onSelect={setSelectedId}
      >
        <View style={styles.row}>
          {!immersive || fullscreenSupported ? (
            <Button
              variant="outline"
              size="md"
              style={styles.target}
              leftIcon={Maximize2}
              onPress={goFullscreen}
              testID="preview-fullscreen"
            >
              {fullscreenLabel(fullscreenSupported, expanded)}
            </Button>
          ) : null}
          {!immersive ? (
            <Button
              variant="outline"
              size="md"
              style={styles.target}
              leftIcon={ExternalLink}
              disabled={!actions.canAct || !httpBase}
              onPress={openInBrowser}
              accessibilityHint="Opens the review page in your browser, where you can comment"
              testID="preview-open-browser"
            >
              Open in browser
            </Button>
          ) : null}
          {others.length > 0 ? (
            <Button
              variant={comparing ? "secondary" : "outline"}
              size="md"
              style={styles.target}
              leftIcon={Columns2}
              onPress={toggleCompare}
              aria-pressed={comparing}
              testID="preview-compare"
            >
              {comparing ? "Stop comparing" : "Compare"}
            </Button>
          ) : null}
        </View>

        {comparing && others.length > 0 ? (
          <CompareChoices others={others} compareId={compare?.id} onChoose={setCompareId} />
        ) : null}
      </VersionReview>
    ),
    [
      selected,
      actions,
      lineage,
      immersive,
      fullscreenSupported,
      goFullscreen,
      expanded,
      httpBase,
      openInBrowser,
      others,
      comparing,
      toggleCompare,
      compare?.id,
    ],
  );

  const [reviewingImage, setReviewingImage] = useState(false);
  const reviewAction = useMemo(
    () => ({
      icon: MoreHorizontal,
      label: "Versions and feedback",
      onPress: () => setReviewingImage(true),
    }),
    [],
  );
  const source = useMemo(() => imageSource(selected, httpBase), [selected, httpBase]);
  if (!reviewingImage && source) {
    return <AttachmentLightbox source={source} onClose={onClose} reviewAction={reviewAction} />;
  }
  if (immersive) {
    return (
      <PreviewWindow
        title={selected.title}
        canOpen={actions.canAct}
        onOpen={openInBrowser}
        onClose={onClose}
        onSplit={openInSplit ? split : undefined}
        review={review}
        stageRef={stageRef}
      >
        <View style={[styles.pages, compact && styles.stageColumn]}>
          <PreviewStage version={selected} httpBase={httpBase} edgeToEdge />
          {compare ? <PreviewStage version={compare} httpBase={httpBase} edgeToEdge /> : null}
        </View>
      </PreviewWindow>
    );
  }

  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible
      onClose={onClose}
      header={header}
      snapPoints={FULL_SHEET_SNAP_POINTS}
      desktopMaxWidth={expanded ? 100_000 : 1100}
      desktopHeight={expanded ? "100%" : "90%"}
      testID="preview-zoom"
    >
      <View style={styles.body}>
        {live ? <LivePreviewStatus serverId={serverId} live={live} /> : null}
        <View
          ref={stageRef}
          style={[styles.stageRow, compact && styles.stageColumn, expanded && styles.stageExpanded]}
        >
          <PreviewStage version={selected} httpBase={httpBase} />
          {compare ? <PreviewStage version={compare} httpBase={httpBase} /> : null}
        </View>

        {review}
      </View>
    </AdaptiveModalSheet>
  );
}

function canShowPage(version: PreviewVersion, httpBase: string | null) {
  return (
    SNAPSHOT_FRAME_AVAILABLE && !!httpBase && (version.kind === "web" || version.kind === "deck")
  );
}

function VersionReview({
  selected,
  actions,
  lineage,
  onSelect,
  children,
}: {
  selected: PreviewVersion;
  actions: PreviewsActions;
  lineage: PreviewLineage;
  onSelect: (id: string) => void;
  children: React.ReactNode;
}) {
  return (
    <>
      {children}
      <OwnerControls key={selected.id} version={selected} actions={actions} />

      <Text style={styles.sectionTitle}>Versions</Text>
      <View>
        {lineage.versions.map((version) => (
          <VersionRow
            key={version.id}
            version={version}
            selected={version.id === selected.id}
            onSelect={onSelect}
          />
        ))}
      </View>

      <Text style={styles.sectionTitle}>
        {selected.annotations.length > 0
          ? `Comments on version ${selected.number}`
          : "No comments on this version yet. Open it in your browser to add some."}
      </Text>
      {selected.annotations.map((annotation) => (
        <AnnotationRow key={annotation.id} annotation={annotation} />
      ))}
    </>
  );
}

function fullscreenLabel(supported: boolean, expanded: boolean): string {
  if (supported) return "Full screen";
  return expanded ? "Shrink" : "Expand";
}

function CompareChoices({
  others,
  compareId,
  onChoose,
}: {
  others: PreviewVersion[];
  compareId: string | undefined;
  onChoose: (id: string) => void;
}) {
  return (
    <View style={styles.row}>
      <Text style={styles.meta}>Compare with</Text>
      {others.map((other) => (
        <CompareChoice
          key={other.id}
          version={other}
          chosen={other.id === compareId}
          onChoose={onChoose}
        />
      ))}
    </View>
  );
}

function CompareChoice({
  version,
  chosen,
  onChoose,
}: {
  version: PreviewVersion;
  chosen: boolean;
  onChoose: (id: string) => void;
}) {
  const choose = useCallback(() => onChoose(version.id), [onChoose, version.id]);
  const accessibilityState = useMemo(() => ({ selected: chosen }), [chosen]);
  return (
    <Button
      variant={chosen ? "secondary" : "ghost"}
      size="md"
      style={styles.target}
      onPress={choose}
      accessibilityState={accessibilityState}
    >
      {`v${version.number}`}
    </Button>
  );
}

/** Rating, approval and removal for the selected version. Keyed by version, so a pending
 * removal confirmation never carries over to another version. */
function OwnerControls({
  version,
  actions,
}: {
  version: PreviewVersion;
  actions: PreviewsActions;
}) {
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const disabled = !actions.canAct || actions.pending;
  const { act } = actions;
  const rate = useCallback(
    (rating: number | null) => act({ kind: "rate", versionId: version.id, rating }),
    [act, version.id],
  );
  const askRemove = useCallback(() => setConfirmingRemove(true), []);
  const cancelRemove = useCallback(() => setConfirmingRemove(false), []);
  const remove = useCallback(() => {
    setConfirmingRemove(false);
    act({ kind: "remove", versionId: version.id });
  }, [act, version.id]);
  return (
    <View style={styles.row}>
      <StarRating rating={version.rating} disabled={!actions.canAct} onRate={rate} />
      {confirmingRemove ? (
        <>
          <Button
            variant="destructive"
            size="md"
            style={styles.target}
            disabled={disabled}
            onPress={remove}
            testID="preview-remove-confirm"
          >
            {`Remove version ${version.number}`}
          </Button>
          <Button variant="ghost" size="md" style={styles.target} onPress={cancelRemove}>
            Cancel
          </Button>
        </>
      ) : (
        <Button
          variant="ghost"
          size="md"
          style={styles.target}
          leftIcon={Trash2}
          disabled={disabled}
          onPress={askRemove}
          testID="preview-remove"
        >
          Remove
        </Button>
      )}
    </View>
  );
}

function PreviewStage({
  version,
  httpBase,
  edgeToEdge,
}: {
  version: PreviewVersion;
  httpBase: string | null;
  edgeToEdge?: boolean;
}) {
  if (version.kind === "model" && httpBase) {
    return (
      <View style={edgeToEdge ? styles.page : styles.stage}>
        <Model3dViewer
          uri={modelSnapshotUrl(httpBase, version)}
          label={`${version.title}, version ${version.number}`}
          testID={`preview-model-${version.id}`}
        />
      </View>
    );
  }
  if (version.kind !== "url" && SNAPSHOT_FRAME_AVAILABLE && httpBase) {
    return (
      <View style={edgeToEdge ? styles.page : styles.stage}>
        <SnapshotFrame
          src={snapshotUrl(httpBase, version.id, true)}
          kind={version.kind}
          title={`${version.title}, version ${version.number}`}
          testID={`preview-frame-${version.id}`}
        />
      </View>
    );
  }
  return (
    <View style={[styles.stage, styles.stageFallback]}>
      <PreviewThumb version={version} httpBase={httpBase} />
      <Text style={styles.meta}>
        {version.kind === "url"
          ? "This is a live page, not a frozen copy. Open it in your browser to see it."
          : `Version ${version.number}. Open it in your browser to see the full page.`}
      </Text>
    </View>
  );
}

function VersionRow({
  version,
  selected,
  onSelect,
}: {
  version: PreviewVersion;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const select = useCallback(() => onSelect(version.id), [onSelect, version.id]);
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  return (
    <PressHighlight
      onPress={select}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      style={selected ? styles.versionRowSelected : styles.versionRow}
      testID={`preview-version-${version.id}`}
    >
      <View style={styles.versionHeading}>
        <Text style={styles.versionTitle}>{`v${version.number}`}</Text>
        <Text style={styles.meta}>{formatTimeAgo(new Date(version.createdAt))}</Text>
        {version.rating ? <Text style={styles.meta}>{`${version.rating} of 5`}</Text> : null}
      </View>
      {version.note ? <Text style={styles.note}>{version.note}</Text> : null}
    </PressHighlight>
  );
}

/** Comment text and selection fields come from the previewed page; plain text only. */
function AnnotationRow({ annotation }: { annotation: PreviewAnnotation }) {
  const meta = [
    annotationLocation(annotation),
    annotation.rating ? `${annotation.rating} of 5` : null,
    formatTimeAgo(new Date(annotation.createdAt)),
    annotation.delivery === "queued" ? "Sent to the thread" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <View style={styles.annotation}>
      <Text style={styles.note}>{annotation.comment}</Text>
      <Text style={styles.meta} numberOfLines={1}>
        {meta}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { padding: theme.spacing[4], gap: theme.spacing[3] },
  pages: { flex: 1, flexDirection: "row", minHeight: 0 },
  page: { flex: 1, minHeight: 0, minWidth: 0 },
  stageRow: { flexDirection: "row", gap: theme.spacing[2], height: 520 },
  stageColumn: { flexDirection: "column", height: undefined },
  stageExpanded: { height: 800 },
  stage: {
    flex: 1,
    minHeight: 320,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.controlBorder,
    overflow: "hidden",
    backgroundColor: theme.colors.surface1,
  },
  stageFallback: { padding: theme.spacing[3], gap: theme.spacing[2], justifyContent: "center" },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[2] },
  target: { minHeight: 44 },
  sectionTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  versionRow: {
    minHeight: 44,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    gap: theme.spacing[1],
    justifyContent: "center",
  },
  // A complete style of its own: combining two styles at module scope would read the
  // stylesheet before the persisted theme loads.
  versionRowSelected: {
    minHeight: 44,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    gap: theme.spacing[1],
    justifyContent: "center",
    backgroundColor: theme.colors.surface2,
  },
  versionHeading: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  versionTitle: { color: theme.colors.foreground, fontWeight: theme.fontWeight.medium },
  note: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  meta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  annotation: {
    gap: theme.spacing[0.5],
    paddingVertical: theme.spacing[2],
    borderTopWidth: 1,
    borderTopColor: theme.colors.divider,
  },
}));

function imageSource(
  selected: PreviewVersion,
  httpBase: string | null,
): ImageLightboxSource | null {
  if (selected.kind !== "image" || !httpBase || !selected.hasThumbnail) return null;
  const uri = thumbnailUrl(httpBase, selected.id);
  return { type: "uri", uri, gallery: [{ uri, fileName: selected.entry || selected.title }] };
}

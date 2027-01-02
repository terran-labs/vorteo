import { Archive, Box, CheckCheck, Columns2, ExternalLink } from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { Image, Linking, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet, FULL_SHEET_SNAP_POINTS } from "@/components/adaptive-modal-sheet";
import { Model3dViewer } from "@/components/model-3d-viewer";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { BeforeAfterWipe } from "@/task-checklist/before-after-wipe";
import { TaskStagePill, TaskTimingBadge } from "@/task-checklist/row-telemetry";
import type { Theme } from "@/styles/theme";
import {
  buildWallboardColumns,
  isModelMediaUrl,
  type GlobalTaskRow,
  type GlobalWallboardColumn,
} from "./model";

const ThemedBox = withUnistyles(Box);
const ThemedCheckCheck = withUnistyles(CheckCheck);
const ThemedExternal = withUnistyles(ExternalLink);
const ThemedColumns = withUnistyles(Columns2);
const successIcon = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const INITIAL_COLUMN_ROWS = 24;

function SpotlightCard({
  row,
  pending,
  onSelectThread,
  onArchiveOne,
  onOpenWipe,
  onOpenModel,
}: {
  row: GlobalTaskRow;
  pending: boolean;
  onSelectThread: (serverId: string, agentId: string) => void;
  onArchiveOne: (row: GlobalTaskRow) => void;
  onOpenWipe: (row: GlobalTaskRow) => void;
  onOpenModel: (row: GlobalTaskRow) => void;
}) {
  const openThread = useCallback(
    () => onSelectThread(row.serverId, row.agentId),
    [onSelectThread, row.agentId, row.serverId],
  );
  const archive = useCallback(() => onArchiveOne(row), [onArchiveOne, row]);
  const openWipe = useCallback(() => onOpenWipe(row), [onOpenWipe, row]);
  const openModel = useCallback(() => onOpenModel(row), [onOpenModel, row]);
  const openPreview = useCallback(() => {
    if (row.links.previewUrl) void Linking.openURL(row.links.previewUrl);
  }, [row.links.previewUrl]);

  const mediaUrl = row.links.latestMedia?.url;
  const isModel = isModelMediaUrl(mediaUrl);
  const hasWipe = Boolean(mediaUrl && row.links.latestMedia?.beforeUrl);
  const mediaSource = useMemo(
    () => (mediaUrl && !isModel ? { uri: mediaUrl } : null),
    [isModel, mediaUrl],
  );

  return (
    <View style={styles.spotlightCard} testID={`wallboard-spotlight-${row.key}`}>
      {isModel && mediaUrl ? (
        <PressHighlight
          onPress={openModel}
          style={[styles.spotlightMedia, styles.modelThumb]}
          accessibilityRole="button"
          accessibilityLabel={`Inspect 3D model for ${row.task.text}`}
          testID={`wallboard-spotlight-model-${row.key}`}
        >
          <ThemedBox size={28} uniProps={mutedIcon} />
          <Text style={styles.modelThumbLabel}>Inspect 3D Model</Text>
        </PressHighlight>
      ) : null}
      {!isModel && mediaSource ? (
        <PressHighlight
          onPress={hasWipe ? openWipe : openThread}
          style={styles.spotlightMedia}
          accessibilityRole="button"
          accessibilityLabel={
            hasWipe ? `Compare before and after for ${row.task.text}` : `Open ${row.task.text}`
          }
        >
          <Image source={mediaSource} style={styles.spotlightImage} resizeMode="cover" />
          {hasWipe ? (
            <View style={styles.wipeBadge}>
              <ThemedColumns size={11} uniProps={mutedIcon} />
              <Text style={styles.wipeBadgeText}>B/A</Text>
            </View>
          ) : null}
        </PressHighlight>
      ) : null}
      <View style={styles.spotlightBody}>
        <View style={styles.cardMetaRow}>
          <Text style={styles.metaBadge} numberOfLines={1}>
            {row.projectName}
          </Text>
          {row.links.pr ? <Text style={styles.metaBadge}>{row.links.pr.label}</Text> : null}
          {row.timing ? <TaskTimingBadge timing={row.timing} taskId={row.task.id} /> : null}
        </View>
        <PressHighlight onPress={openThread} accessibilityRole="button">
          <Text style={styles.cardTitle} numberOfLines={2}>
            {row.task.text}
          </Text>
        </PressHighlight>
        <View style={styles.spotlightActions}>
          {row.links.previewUrl ? (
            <PressHighlight
              onPress={openPreview}
              style={styles.smallAction}
              accessibilityRole="button"
            >
              <ThemedExternal size={12} uniProps={mutedIcon} />
              <Text style={styles.smallActionText}>Preview</Text>
            </PressHighlight>
          ) : null}
          {hasWipe ? (
            <PressHighlight
              onPress={openWipe}
              style={styles.smallAction}
              accessibilityRole="button"
            >
              <ThemedColumns size={12} uniProps={mutedIcon} />
              <Text style={styles.smallActionText}>Compare</Text>
            </PressHighlight>
          ) : null}
          {row.supportsArchive && row.task.id ? (
            <PressHighlight
              onPress={archive}
              disabled={pending}
              style={styles.validateChip}
              accessibilityRole="button"
              accessibilityLabel={`Validate and archive ${row.task.text}`}
            >
              <ThemedCheckCheck size={13} uniProps={successIcon} />
              <Text style={styles.validateChipText}>Archive</Text>
            </PressHighlight>
          ) : null}
        </View>
      </View>
    </View>
  );
}

function WallboardTile({
  row,
  onSelectThread,
}: {
  row: GlobalTaskRow;
  onSelectThread: (serverId: string, agentId: string) => void;
}) {
  const openThread = useCallback(
    () => onSelectThread(row.serverId, row.agentId),
    [onSelectThread, row.agentId, row.serverId],
  );
  const stalledRed = row.timing?.severity === "red";
  const stalledAmber = row.timing?.severity === "amber";
  const title =
    row.task.status === "in_progress" && row.task.activeForm ? row.task.activeForm : row.task.text;

  return (
    <PressHighlight
      onPress={openThread}
      style={[
        styles.tile,
        stalledRed && styles.tileRed,
        !stalledRed && stalledAmber && styles.tileAmber,
      ]}
      accessibilityRole="button"
      testID={`wallboard-tile-${row.key}`}
    >
      <View style={styles.cardMetaRow}>
        <Text style={styles.metaBadge} numberOfLines={1}>
          {row.links.issue?.label ?? row.projectName}
        </Text>
        {row.timing ? <TaskTimingBadge timing={row.timing} taskId={row.task.id} /> : null}
      </View>
      <Text style={styles.cardTitle} numberOfLines={2}>
        {title}
      </Text>
      <View style={styles.tileFooter}>
        <Text style={styles.tileSub} numberOfLines={1}>
          {row.projectName} · {row.categoryLabel}
        </Text>
        <Text style={styles.tileProvider}>{row.providerLabel}</Text>
      </View>
      {row.showHostBadge || row.isSystemManaged ? (
        <View style={styles.badgeLine}>
          {row.isSystemManaged ? <Text style={styles.systemTag}>System</Text> : null}
          {row.showHostBadge ? (
            <Text style={row.trust === "dev" ? styles.devTag : styles.hostTag}>
              {row.trust === "dev" ? `${row.hostLabel} · Dev` : row.hostLabel}
            </Text>
          ) : null}
          <TaskStagePill stage={row.stage} taskId={row.task.id} />
        </View>
      ) : null}
    </PressHighlight>
  );
}

function WallboardColumn({
  column,
  onSelectThread,
}: {
  column: GlobalWallboardColumn;
  onSelectThread: (serverId: string, agentId: string) => void;
}) {
  const [limit, setLimit] = useState(INITIAL_COLUMN_ROWS);
  const visibleRows = useMemo(() => column.rows.slice(0, limit), [column.rows, limit]);
  const remaining = Math.max(0, column.rows.length - visibleRows.length);
  const showMore = useCallback(() => setLimit((prev) => prev + INITIAL_COLUMN_ROWS), []);

  return (
    <View style={styles.column} testID={`wallboard-col-${column.key}`}>
      <View style={styles.colHeader}>
        <Text style={styles.colTitle}>{column.title}</Text>
        <Text style={styles.colCount}>{column.rows.length}</Text>
      </View>
      <View style={styles.colBody}>
        {column.rows.length === 0 ? (
          <Text style={styles.emptyCol}>Clear</Text>
        ) : (
          <>
            {visibleRows.map((row) => (
              <WallboardTile key={row.key} row={row} onSelectThread={onSelectThread} />
            ))}
            {remaining > 0 ? (
              <Button size="sm" variant="ghost" onPress={showMore}>
                {`+${remaining} more`}
              </Button>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}

/**
 * Dedicated-monitor Wallboard mode: Top Ready-to-Validate Preview Spotlight
 * (with live previews, tap-to-inspect 3D models, and Before/After wipe) + 4 balanced ship-stage columns.
 */
export function GlobalTasksWallboardView({
  rows,
  pendingKeys,
  bulkArchiving,
  onSelectThread,
  onArchiveOne,
  onArchiveValidatedAll,
}: {
  rows: readonly GlobalTaskRow[];
  pendingKeys: ReadonlySet<string>;
  bulkArchiving: boolean;
  onSelectThread: (serverId: string, agentId: string) => void;
  onArchiveOne: (row: GlobalTaskRow) => void;
  onArchiveValidatedAll: (rows: readonly GlobalTaskRow[]) => void;
}) {
  const [wipeRow, setWipeRow] = useState<GlobalTaskRow | null>(null);
  const [modelRow, setModelRow] = useState<GlobalTaskRow | null>(null);
  const readyRows = useMemo(() => rows.filter((row) => row.readyToValidate), [rows]);
  const archivableReadyRows = useMemo(
    () => readyRows.filter((row) => row.supportsArchive && Boolean(row.task.id)),
    [readyRows],
  );
  const columns = useMemo(() => buildWallboardColumns(rows), [rows]);
  const handleArchiveAll = useCallback(
    () => onArchiveValidatedAll(archivableReadyRows),
    [archivableReadyRows, onArchiveValidatedAll],
  );
  const closeWipe = useCallback(() => setWipeRow(null), []);
  const closeModel = useCallback(() => setModelRow(null), []);
  const wipeHeader = useMemo(
    () => ({ title: wipeRow?.task.text ?? "Before / After comparison" }),
    [wipeRow?.task.text],
  );
  const modelHeader = useMemo(
    () => ({ title: modelRow?.task.text ?? "3D model preview" }),
    [modelRow?.task.text],
  );

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      testID="global-tasks-wallboard"
    >
      {readyRows.length > 0 ? (
        <View style={styles.spotlightSection}>
          <View style={styles.spotlightHeader}>
            <Text style={styles.spotlightTitle}>
              {`READY TO VALIDATE: PREVIEW SPOTLIGHT (${readyRows.length})`}
            </Text>
            {archivableReadyRows.length > 0 ? (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={Archive}
                disabled={bulkArchiving}
                onPress={handleArchiveAll}
                testID="wallboard-archive-validated"
              >
                {`Archive validated (${archivableReadyRows.length})`}
              </Button>
            ) : null}
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.spotlightStrip}
          >
            {readyRows.map((row) => (
              <SpotlightCard
                key={row.key}
                row={row}
                pending={pendingKeys.has(row.key)}
                onSelectThread={onSelectThread}
                onArchiveOne={onArchiveOne}
                onOpenWipe={setWipeRow}
                onOpenModel={setModelRow}
              />
            ))}
          </ScrollView>
        </View>
      ) : null}

      <View style={styles.columnsGrid}>
        {columns.map((column) => (
          <WallboardColumn key={column.key} column={column} onSelectThread={onSelectThread} />
        ))}
      </View>

      {wipeRow && wipeRow.links.latestMedia?.beforeUrl && wipeRow.links.latestMedia.url ? (
        <AdaptiveModalSheet
          visible
          onClose={closeWipe}
          header={wipeHeader}
          snapPoints={FULL_SHEET_SNAP_POINTS}
          desktopMaxWidth={960}
        >
          <View style={styles.wipeModalBody}>
            <BeforeAfterWipe
              beforeUri={wipeRow.links.latestMedia.beforeUrl}
              afterUri={wipeRow.links.latestMedia.url}
              height={360}
            />
          </View>
        </AdaptiveModalSheet>
      ) : null}

      {modelRow && modelRow.links.latestMedia?.url ? (
        <AdaptiveModalSheet
          visible
          onClose={closeModel}
          header={modelHeader}
          snapPoints={FULL_SHEET_SNAP_POINTS}
          desktopMaxWidth={960}
        >
          <View style={styles.wipeModalBody}>
            <Model3dViewer
              height={460}
              uri={modelRow.links.latestMedia.url}
              label={modelRow.task.text}
            />
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1 },
  content: { padding: theme.spacing[3], gap: theme.spacing[4] },
  spotlightSection: { gap: theme.spacing[2] },
  spotlightHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  spotlightTitle: {
    fontSize: 11,
    fontWeight: theme.fontWeight.bold,
    color: theme.colors.statusSuccess,
    letterSpacing: 0.5,
    flexShrink: 1,
  },
  spotlightStrip: { flexDirection: "row", gap: theme.spacing[3], paddingBottom: 4 },
  spotlightCard: {
    width: 320,
    maxWidth: "100%",
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.divider,
    overflow: "hidden",
  },
  spotlightMedia: {
    width: "100%",
    height: 140,
    position: "relative",
    backgroundColor: theme.colors.surface2,
  },
  modelThumb: {
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  modelThumbLabel: {
    fontSize: 12,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foregroundMuted,
  },
  spotlightImage: { width: "100%", height: "100%" },
  wipeBadge: {
    position: "absolute",
    top: 8,
    right: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: theme.borderRadius.full,
    backgroundColor: "rgba(9,11,16,0.72)",
  },
  wipeBadgeText: { fontSize: 10, color: "#FFFFFF", fontWeight: theme.fontWeight.semibold },
  spotlightBody: { padding: theme.spacing[2], gap: theme.spacing[1.5] },
  spotlightActions: { flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 4 },
  smallAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  smallActionText: { fontSize: 11, color: theme.colors.foregroundMuted },
  validateChip: {
    marginLeft: "auto",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: theme.borderRadius.md,
    backgroundColor: "rgba(34, 197, 94, 0.16)",
  },
  validateChipText: {
    fontSize: 11,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.statusSuccess,
  },
  columnsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[3],
    alignItems: "flex-start",
  },
  column: {
    flex: 1,
    minWidth: 260,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.divider,
    padding: theme.spacing[2],
    gap: theme.spacing[2],
  },
  colHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: 6,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.divider,
  },
  colTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  colCount: {
    fontSize: 11,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  colBody: { gap: theme.spacing[2] },
  emptyCol: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
    textAlign: "center",
    paddingVertical: theme.spacing[4],
  },
  tile: {
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    borderWidth: theme.borderWidth[1],
    borderColor: "transparent",
    gap: 6,
  },
  tileAmber: { borderColor: "rgba(245, 158, 11, 0.45)" },
  tileRed: { borderColor: "rgba(239, 68, 68, 0.55)" },
  cardMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  metaBadge: { fontSize: 11, color: theme.colors.foregroundMuted, flexShrink: 1 },
  cardTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  tileFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  tileSub: { fontSize: 11, color: theme.colors.foregroundExtraMuted, flex: 1 },
  tileProvider: { fontSize: 11, color: theme.colors.foregroundMuted },
  badgeLine: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  systemTag: { fontSize: 10, fontWeight: theme.fontWeight.semibold, color: theme.colors.accent },
  devTag: {
    fontSize: 10,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.statusWarning,
  },
  hostTag: { fontSize: 10, color: theme.colors.foregroundExtraMuted },
  wipeModalBody: { padding: theme.spacing[3] },
}));

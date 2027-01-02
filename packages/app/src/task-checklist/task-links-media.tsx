import { useCallback, useMemo, useState } from "react";
import { Image, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  CircleDot,
  ExternalLink,
  GitPullRequest,
  Image as ImageIcon,
  Layers,
  Play,
} from "lucide-react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusBadge } from "@/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { isWeb } from "@/constants/platform";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import { BeforeAfterWipe } from "./before-after-wipe";
import type { TaskLinksSummary, TaskMediaSummary, TaskReferenceLink } from "./monitor-model";

const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedCircleDot = withUnistyles(CircleDot);
const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedPlay = withUnistyles(Play);
const ThemedLayers = withUnistyles(Layers);
const ThemedImageIcon = withUnistyles(ImageIcon);

const mutedIconProps = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const successIconProps = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const foregroundIconProps = (theme: Theme) => ({ color: theme.colors.foreground });

function referenceStateVariant(state: string | null): "success" | "warning" | "error" | "muted" {
  if (!state) return "muted";
  const key = state.toLowerCase();
  if (key === "merged" || key === "open" || key === "passing" || key === "clean") return "success";
  if (key === "draft" || key === "pending" || key === "behind") return "warning";
  if (key === "closed" || key === "failing" || key === "dirty" || key === "conflicting") {
    return "error";
  }
  return "muted";
}

function GitHubReferencePill({
  kind,
  link,
  taskId,
}: {
  kind: "issue" | "pr";
  link: TaskReferenceLink;
  taskId?: string;
}) {
  const Icon = kind === "pr" ? ThemedGitPullRequest : ThemedCircleDot;
  const open = useCallback(() => {
    if (link.url) void openExternalUrl(link.url);
  }, [link.url]);
  const previewSource = useMemo(
    () => (link.previewImageUrl ? { uri: link.previewImageUrl } : null),
    [link.previewImageUrl],
  );

  return (
    <Tooltip enabledOnDesktop enabledOnMobile>
      <TooltipTrigger asChild>
        <PressHighlight
          accessibilityRole={link.url ? "link" : "text"}
          accessibilityLabel={`${kind === "pr" ? "Pull request" : "Issue"} ${link.label}`}
          disabled={!link.url}
          onPress={open}
          style={[styles.linkPill, link.url && styles.linkPillHoverable]}
          testID={taskId ? `checklist-${kind}-link-${taskId}` : undefined}
        >
          <Icon size={11} uniProps={mutedIconProps} />
          <Text style={styles.linkText} numberOfLines={1}>
            {link.label}
          </Text>
          {link.ciState ? (
            <View
              style={[
                styles.ciDot,
                link.ciState === "passing" && styles.ciPass,
                link.ciState === "failing" && styles.ciFail,
                link.ciState === "pending" && styles.ciPending,
              ]}
            />
          ) : null}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent maxWidth={340}>
        <View style={styles.popoverBody}>
          <View style={styles.popoverHeader}>
            <Text style={styles.popoverTitle} numberOfLines={2}>
              {link.title ?? `${kind === "pr" ? "Pull Request" : "Issue"} ${link.label}`}
            </Text>
            {link.state ? (
              <StatusBadge
                label={link.state}
                variant={referenceStateVariant(link.state)}
                size="xs"
              />
            ) : null}
          </View>
          {link.labels.length > 0 ? (
            <View style={styles.labelWrap}>
              {link.labels.slice(0, 5).map((label) => (
                <StatusBadge key={label} label={label} size="xs" />
              ))}
            </View>
          ) : null}
          {link.ciState || link.mergeable ? (
            <Text style={styles.popoverMeta}>
              {[
                link.ciState ? `CI: ${link.ciState}` : null,
                link.mergeable ? `Merge: ${link.mergeable}` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
          {previewSource ? (
            <Image source={previewSource} style={styles.popoverImage} resizeMode="cover" />
          ) : null}
          {link.url ? <Text style={styles.popoverHint}>Click to open on GitHub</Text> : null}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

function PreviewLinkPill({ url, taskId }: { url: string; taskId?: string }) {
  const open = useCallback(() => {
    void openExternalUrl(url);
  }, [url]);
  return (
    <Tooltip enabledOnDesktop enabledOnMobile>
      <TooltipTrigger asChild>
        <PressHighlight
          accessibilityRole="link"
          accessibilityLabel="Open live preview"
          onPress={open}
          style={[styles.linkPill, styles.previewPill, styles.linkPillHoverable]}
          testID={taskId ? `checklist-preview-link-${taskId}` : undefined}
        >
          <ThemedExternalLink size={11} uniProps={successIconProps} />
          <Text style={styles.previewText} numberOfLines={1}>
            Preview
          </Text>
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent maxWidth={320}>
        <TooltipText label="Live preview" description={url} />
      </TooltipContent>
    </Tooltip>
  );
}

const WEB_VIDEO_STYLE = { width: "100%", maxHeight: 380, borderRadius: 8 } as const;

function MediaModalContent({
  isVideo,
  hasBeforeAfter,
  media,
  imageSource,
  taskId,
  taskTitle,
  onOpenVideo,
}: {
  isVideo: boolean;
  hasBeforeAfter: boolean;
  media: TaskMediaSummary;
  imageSource: { uri: string };
  taskId?: string;
  taskTitle: string;
  onOpenVideo: () => void;
}) {
  if (isVideo) {
    if (isWeb) {
      return <video src={media.url} controls playsInline style={WEB_VIDEO_STYLE} />;
    }
    return (
      <PressHighlight
        accessibilityRole="link"
        accessibilityLabel={`Open video for ${taskTitle}`}
        onPress={onOpenVideo}
        style={styles.videoFallbackButton}
      >
        <ThemedPlay size={16} uniProps={foregroundIconProps} />
        <Text style={styles.popoverTitle}>Open video clip</Text>
      </PressHighlight>
    );
  }
  if (hasBeforeAfter && media.beforeUrl) {
    return (
      <BeforeAfterWipe
        beforeUri={media.beforeUrl}
        afterUri={media.url}
        height={340}
        testID={taskId ? `checklist-wipe-${taskId}` : undefined}
      />
    );
  }
  return <Image source={imageSource} style={styles.modalImage} resizeMode="contain" />;
}

function LatestMediaThumb({
  media,
  taskId,
  taskTitle,
}: {
  media: TaskMediaSummary;
  taskId?: string;
  taskTitle: string;
}) {
  const [modalOpen, setModalOpen] = useState(false);
  const openModal = useCallback(() => setModalOpen(true), []);
  const closeModal = useCallback(() => setModalOpen(false), []);
  const openVideo = useCallback(() => {
    void openExternalUrl(media.url);
  }, [media.url]);
  const imageSource = useMemo(() => ({ uri: media.url }), [media.url]);
  const modalHeader = useMemo(
    () => ({ title: media.caption ?? taskTitle }),
    [media.caption, taskTitle],
  );
  const hasBeforeAfter = Boolean(media.beforeUrl && media.url);
  const isVideo = media.kind === "video";

  return (
    <>
      <Tooltip enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <PressHighlight
            accessibilityRole="button"
            accessibilityLabel={
              hasBeforeAfter
                ? `Compare before and after preview for ${taskTitle}`
                : `Inspect latest media for ${taskTitle}`
            }
            onPress={openModal}
            style={styles.thumbButton}
            testID={taskId ? `checklist-media-thumb-${taskId}` : undefined}
          >
            {isVideo ? (
              <View style={styles.thumbPlaceholder}>
                <ThemedPlay size={11} uniProps={foregroundIconProps} />
              </View>
            ) : (
              <Image source={imageSource} style={styles.thumbImage} resizeMode="cover" />
            )}
            {hasBeforeAfter ? (
              <View style={styles.compareBadge}>
                <ThemedLayers size={9} uniProps={foregroundIconProps} />
              </View>
            ) : null}
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent maxWidth={320}>
          <View style={styles.popoverBody}>
            <Text style={styles.popoverTitle}>
              {media.caption ??
                (hasBeforeAfter ? "Before / After preview" : "Latest preview media")}
            </Text>
            {!isVideo ? (
              <Image source={imageSource} style={styles.popoverImage} resizeMode="cover" />
            ) : (
              <View style={styles.videoMeta}>
                <ThemedImageIcon size={12} uniProps={mutedIconProps} />
                <Text style={styles.popoverMeta}>Click to open video clip</Text>
              </View>
            )}
            <Text style={styles.popoverHint}>
              {hasBeforeAfter ? "Click to scrub Before / After slider" : "Click to enlarge"}
            </Text>
          </View>
        </TooltipContent>
      </Tooltip>

      {modalOpen ? (
        <AdaptiveModalSheet
          visible
          onClose={closeModal}
          header={modalHeader}
          desktopMaxWidth={640}
          testID={taskId ? `checklist-media-modal-${taskId}` : "checklist-media-modal"}
        >
          <View style={styles.modalBody}>
            <MediaModalContent
              isVideo={isVideo}
              hasBeforeAfter={hasBeforeAfter}
              media={media}
              imageSource={imageSource}
              taskId={taskId}
              taskTitle={taskTitle}
              onOpenVideo={openVideo}
            />
            {media.caption ? <Text style={styles.popoverMeta}>{media.caption}</Text> : null}
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}

/**
 * Replace-in-place links (single Issue, single PR, single Preview URL) and single latest media
 * thumbnail (with interactive Before/After wipe comparison when a before snapshot is attached).
 */
export function TaskLinksMedia({
  links,
  taskId,
  taskTitle,
}: {
  links: TaskLinksSummary;
  taskId?: string;
  taskTitle: string;
}) {
  if (!links.issue && !links.pr && !links.previewUrl && !links.latestMedia) return null;
  return (
    <View style={styles.group} testID={taskId ? `checklist-links-${taskId}` : undefined}>
      {links.issue ? <GitHubReferencePill kind="issue" link={links.issue} taskId={taskId} /> : null}
      {links.pr ? <GitHubReferencePill kind="pr" link={links.pr} taskId={taskId} /> : null}
      {links.previewUrl ? <PreviewLinkPill url={links.previewUrl} taskId={taskId} /> : null}
      {links.latestMedia ? (
        <LatestMediaThumb media={links.latestMedia} taskId={taskId} taskTitle={taskTitle} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  group: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  linkPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    maxWidth: 96,
  },
  linkPillHoverable: hoverStyle({
    backgroundColor: theme.colors.surface3,
  }),
  previewPill: {
    backgroundColor: theme.colors.statusSuccessTint,
  },
  linkText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  previewText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusSuccess,
    fontWeight: theme.fontWeight.medium,
  },
  ciDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  ciPass: { backgroundColor: theme.colors.statusDotSuccess },
  ciFail: { backgroundColor: theme.colors.statusDotDanger },
  ciPending: { backgroundColor: theme.colors.statusDotWarning },
  thumbButton: {
    width: 28,
    height: 20,
    borderRadius: theme.borderRadius.sm,
    overflow: "hidden",
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    position: "relative",
  },
  thumbImage: {
    width: "100%",
    height: "100%",
  },
  thumbPlaceholder: {
    width: "100%",
    height: "100%",
    alignItems: "center",
    justifyContent: "center",
  },
  compareBadge: {
    position: "absolute",
    right: 1,
    bottom: 1,
    width: 12,
    height: 12,
    borderRadius: 3,
    backgroundColor: theme.colors.surface0,
    alignItems: "center",
    justifyContent: "center",
    opacity: 0.9,
  },
  popoverBody: {
    gap: theme.spacing[1.5],
  },
  popoverHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  popoverTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    flex: 1,
  },
  labelWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
  },
  popoverMeta: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  popoverHint: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
  },
  popoverImage: {
    width: "100%",
    height: 132,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  videoMeta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  modalBody: {
    padding: theme.spacing[4],
    gap: theme.spacing[3],
  },
  modalImage: {
    width: "100%",
    height: 340,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  videoFallbackButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
}));

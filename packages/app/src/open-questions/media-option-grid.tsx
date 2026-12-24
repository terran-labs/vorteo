import type { AgentQuestion, QuestionOption } from "@getpaseo/protocol/agent-questions";
import {
  Check,
  CheckSquare,
  Circle,
  CircleDot,
  Image as ImageIcon,
  Maximize2,
  Sparkles,
  Square,
} from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { Image, Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ClipPlayer } from "@/components/clip-player";
import { LinkedText } from "@/components/ui/linked-text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isNative, isWeb } from "@/constants/platform";
import type { ForgeShorthand } from "@/git/forge-shorthand";
import { hoverStyle } from "@/styles/hover";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { optionFrozenMedia, questionMediaSource, questionMediaUrl } from "./media-gallery";

const ThemedImageIcon = withUnistyles(ImageIcon);
const ThemedSparkles = withUnistyles(Sparkles);
const ThemedMaximize = withUnistyles(Maximize2);
const ThemedCheck = withUnistyles(Check);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const accentForegroundIcon = (theme: Theme) => ({ color: theme.colors.accentForeground });
const OVERLAY_ICON_PROPS = () => ({ color: "#FFFFFF" });

const GRID_GAP = 8;
/** Below this a second column leaves pictures too small to judge, so tiles stack. */
const TWO_COLUMN_MIN_WIDTH = 300;
/** From here the grid has room for a third column. */
const THREE_COLUMN_MIN_WIDTH = 640;
/** A tile wider than this stops telling more about its picture and only pushes answers apart. */
const TILE_MAX_WIDTH = 520;
const TILE_ATTRIBUTE = "data-question-option-tile";

/** Whether a question's options are answered as picture tiles rather than rows of buttons. */
export function questionUsesMediaGrid(
  kind: string | undefined,
  options: readonly QuestionOption[],
): boolean {
  return (
    (kind === "choice" || kind === "multi") &&
    options.some((option) => optionFrozenMedia(option).length > 0)
  );
}

/**
 * Columns for a grid `width` wide holding `count` picture tiles: one in a column too narrow for
 * two, two on a phone or a card, three with room for them. Two or four pictures stay in pairs,
 * which fills their rows; three columns would strand one.
 */
export function mediaGridColumns(width: number, count: number): number {
  if (count <= 1 || width < TWO_COLUMN_MIN_WIDTH) return 1;
  if (width < THREE_COLUMN_MIN_WIDTH || count === 2 || count === 4) return 2;
  return 3;
}

function isClip(mimeType: string | undefined): boolean {
  return /^(audio|video)\//.test(mimeType ?? "");
}

function SelectionMark({ multi, selected }: { multi: boolean; selected: boolean }) {
  let Icon = selected ? CircleDot : Circle;
  if (multi) Icon = selected ? CheckSquare : Square;
  return <Icon size={18} color={selected ? styles.markSelected.color : styles.markIdle.color} />;
}

function OptionTile({
  option,
  multi,
  selected,
  recommended,
  disabled,
  httpBase,
  width,
  onToggle,
  onOpenMedia,
  shorthand,
  testID,
  mediaTestID,
}: {
  option: QuestionOption;
  multi: boolean;
  selected: boolean;
  recommended: boolean;
  disabled: boolean;
  httpBase: string | null;
  /** A picture tile's width in the grid; text-only answers span the row. */
  width?: number;
  onToggle: (id: string) => void;
  onOpenMedia: (id: string) => void;
  shorthand?: ForgeShorthand | null;
  testID: string;
  mediaTestID: string;
}) {
  const media = useMemo(() => optionFrozenMedia(option), [option]);
  const clips = useMemo(() => media.filter((item) => isClip(item.mimeType)), [media]);
  const picture = useMemo(() => media.find((item) => !isClip(item.mimeType)), [media]);
  const pictureCount = media.length - clips.length;
  const source = useMemo(
    () => (picture ? questionMediaSource(httpBase, picture.id) : null),
    [httpBase, picture],
  );
  const press = useCallback(() => onToggle(option.id), [onToggle, option.id]);
  const open = useCallback(() => onOpenMedia(option.id), [onOpenMedia, option.id]);
  const accessibilityState = useMemo(() => ({ checked: selected, disabled }), [disabled, selected]);
  const sized = useMemo(() => (width ? inlineUnistylesStyle({ width }) : null), [width]);
  const dataSet = useMemo(() => ({ questionOptionTile: option.id }), [option.id]);
  return (
    <View
      style={[styles.tile, selected ? styles.tileSelected : styles.tileIdle, sized]}
      testID={`${testID}-tile`}
    >
      {clips.length > 0 && httpBase ? (
        <View style={styles.clips}>
          {clips.map((item) => (
            <ClipPlayer
              key={item.id}
              uri={questionMediaUrl(httpBase, item.id)}
              mime={item.mimeType!}
              label={item.caption || option.label}
            />
          ))}
        </View>
      ) : null}
      <PressHighlight
        accessibilityRole={multi ? "checkbox" : "radio"}
        accessibilityLabel={recommended ? `${option.label}, recommended` : option.label}
        accessibilityState={accessibilityState}
        aria-checked={selected}
        disabled={disabled}
        onPress={press}
        style={[styles.select, !selected && !disabled && styles.selectHoverable]}
        dataSet={dataSet}
        testID={testID}
      >
        {picture ? (
          <View style={styles.picture}>
            {source ? (
              <Image
                source={source}
                style={styles.pictureImage}
                resizeMode="contain"
                accessibilityIgnoresInvertColors
              />
            ) : (
              <ThemedImageIcon size={28} uniProps={mutedIcon} />
            )}
            {selected ? (
              <View style={styles.pictureCheck} pointerEvents="none">
                <ThemedCheck size={14} strokeWidth={3} uniProps={accentForegroundIcon} />
              </View>
            ) : null}
          </View>
        ) : null}
        <View style={styles.caption}>
          <SelectionMark multi={multi} selected={selected} />
          <View style={styles.captionText}>
            <Text style={styles.label}>{option.label}</Text>
            {recommended ? (
              <View style={styles.recommended}>
                <ThemedSparkles size={12} uniProps={mutedIcon} />
                <Text style={styles.recommendedText}>Recommended</Text>
              </View>
            ) : null}
          </View>
        </View>
      </PressHighlight>
      {option.description ? (
        <LinkedText
          selectable={isNative || undefined}
          style={styles.description}
          shorthand={shorthand}
        >
          {option.description}
        </LinkedText>
      ) : null}
      {picture ? (
        <PressHighlight
          onPress={open}
          style={styles.expand}
          accessibilityRole="button"
          accessibilityLabel={
            pictureCount > 1
              ? `View ${option.label} full size (${pictureCount} images)`
              : `View ${option.label} full size`
          }
          testID={mediaTestID}
        >
          <View style={styles.expandChip}>
            {pictureCount > 1 ? <Text style={styles.expandCount}>{pictureCount}</Text> : null}
            <ThemedMaximize size={14} uniProps={OVERLAY_ICON_PROPS} />
          </View>
        </PressHighlight>
      ) : null}
    </View>
  );
}

/** Moves focus between tiles with the arrow keys and ticks the focused one with Space. */
function useGridKeys(columns: number, onToggle: (id: string) => void, disabled: boolean) {
  return useCallback(
    (event: {
      key: string;
      target: unknown;
      currentTarget: unknown;
      preventDefault: () => void;
    }) => {
      const target = event.target as HTMLElement | null;
      const group = event.currentTarget as HTMLElement | null;
      const id = target?.getAttribute?.(TILE_ATTRIBUTE);
      if (!id || !group?.querySelectorAll) return;
      if (event.key === " " || event.key === "Spacebar") {
        // react-native-web presses on Enter for every role, but on Space only for buttons.
        event.preventDefault();
        if (!disabled) onToggle(id);
        return;
      }
      const steps: Record<string, number> = {
        ArrowLeft: -1,
        ArrowRight: 1,
        ArrowUp: -columns,
        ArrowDown: columns,
      };
      const step = steps[event.key];
      if (step === undefined) return;
      const tiles = [...group.querySelectorAll<HTMLElement>(`[${TILE_ATTRIBUTE}]`)];
      const next = tiles[tiles.indexOf(target!) + step];
      if (!next) return;
      event.preventDefault();
      next.focus();
    },
    [columns, disabled, onToggle],
  );
}

/**
 * A choice or tick-box question whose answers carry pictures, as a grid of tiles big enough to
 * judge each picture at a glance. Tapping a tile selects its answer and nothing else: the answer
 * is sent by the button under the grid, so a finger landing on a large picture never commits one.
 * The corner button opens the picture full size. Answers without a picture follow as full rows.
 */
export function MediaOptionGrid({
  question,
  options,
  multi,
  recommended,
  selected,
  disabled,
  httpBase,
  onToggle,
  onOpenMedia,
  shorthand,
  testIDPrefix,
}: {
  question: AgentQuestion;
  options: readonly QuestionOption[];
  multi: boolean;
  recommended: ReadonlySet<string>;
  selected: readonly string[];
  disabled: boolean;
  httpBase: string | null;
  onToggle: (id: string) => void;
  onOpenMedia: (optionId: string) => void;
  shorthand?: ForgeShorthand | null;
  testIDPrefix: string;
}) {
  const [width, setWidth] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.floor(event.nativeEvent.layout.width);
    setWidth((current) => (Math.abs(current - next) < 2 ? current : next));
  }, []);
  const pictured = useMemo(
    () => options.filter((option) => optionFrozenMedia(option).length > 0),
    [options],
  );
  const plain = useMemo(
    () => options.filter((option) => optionFrozenMedia(option).length === 0),
    [options],
  );
  const columns = mediaGridColumns(width, pictured.length);
  const tileWidth =
    width > 0
      ? Math.min(TILE_MAX_WIDTH, Math.floor((width - GRID_GAP * (columns - 1)) / columns))
      : undefined;
  const onKeyDown = useGridKeys(columns, onToggle, disabled);
  const keyProps = isWeb ? ({ onKeyDown } as object) : null;
  const renderTile = (option: QuestionOption, tile?: number) => (
    <OptionTile
      key={option.id}
      option={option}
      multi={multi}
      selected={selected.includes(option.id)}
      recommended={recommended.has(option.id)}
      disabled={disabled}
      httpBase={httpBase}
      width={tile}
      onToggle={onToggle}
      onOpenMedia={onOpenMedia}
      shorthand={shorthand}
      testID={`${testIDPrefix}-option-${question.id}-${option.id}`}
      mediaTestID={`${testIDPrefix}-option-media-${question.id}-${option.id}`}
    />
  );
  return (
    <View
      {...keyProps}
      onLayout={onLayout}
      style={styles.group}
      accessibilityRole={multi ? undefined : "radiogroup"}
      role={multi ? "group" : undefined}
      accessibilityLabel={question.question}
      testID={`${testIDPrefix}-media-grid-${question.id}`}
    >
      {/* Tiles wait for the grid's width, so they never flash at a guessed size. */}
      <View style={styles.grid}>
        {tileWidth ? pictured.map((option) => renderTile(option, tileWidth)) : null}
      </View>
      {plain.map((option) => renderTile(option))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  group: { gap: GRID_GAP, width: "100%" },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: GRID_GAP },
  // The built-in appearances mark a tile by its fill; plugin themes keep their outline.
  tile: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    overflow: "hidden",
    position: "relative",
  },
  tileIdle: {
    backgroundColor: theme.colors.surface2,
    borderColor: theme.appearance ? "transparent" : theme.colors.controlBorder,
  },
  tileSelected: {
    backgroundColor: theme.colors.accentSubtle,
    borderColor: theme.appearance ? "transparent" : theme.colors.accent,
  },
  select: { _web: { userSelect: "none" } },
  selectHoverable: hoverStyle({ backgroundColor: theme.colors.hoverFill }),
  clips: { width: "100%" },
  // One shape for every tile keeps the rows level; the picture is fitted inside it, never cropped.
  picture: {
    width: "100%",
    aspectRatio: 4 / 3,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface0,
  },
  pictureImage: { width: "100%", height: "100%" },
  pictureCheck: {
    position: "absolute",
    top: theme.spacing[2],
    left: theme.spacing[2],
    width: 24,
    height: 24,
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.accent,
  },
  caption: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    minHeight: 44,
  },
  captionText: { flex: 1, minWidth: 0, gap: 2 },
  label: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    lineHeight: 20,
  },
  recommended: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  recommendedText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
    ...(isWeb ? { userSelect: "text" as const } : {}),
  },
  markSelected: { color: theme.colors.accent },
  markIdle: { color: theme.colors.foregroundMuted },
  // A 44px target in the picture's corner; the visible chip inside it is smaller.
  expand: {
    position: "absolute",
    top: 0,
    right: 0,
    width: 44,
    height: 44,
    alignItems: "flex-end",
    justifyContent: "flex-start",
    padding: theme.spacing[2],
  },
  expandChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minWidth: 28,
    height: 28,
    paddingHorizontal: 7,
    borderRadius: theme.borderRadius.full,
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.6)",
  },
  expandCount: { color: "#FFFFFF", fontSize: 11, fontWeight: theme.fontWeight.semibold },
}));

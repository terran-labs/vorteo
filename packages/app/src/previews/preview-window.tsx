import {
  ArrowDownLeft,
  ArrowDownRight,
  ArrowUpLeft,
  ArrowUpRight,
  Columns2,
  Ellipsis,
  ExternalLink,
  X,
} from "lucide-react-native";
import { useCallback, useState, type ReactElement, type ReactNode, type Ref } from "react";
import { Text, View } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipHostProvider,
  TooltipText,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useOverlayRegistration } from "@/keyboard";
import { useGlobalOverlayLayer } from "@/lib/overlay-root";
import { WindowChromeRootRegion, useOwnedWindowChromeObstruction } from "@/utils/desktop-window";

const corners = [
  ["top left", ArrowUpLeft],
  ["top right", ArrowUpRight],
  ["bottom left", ArrowDownLeft],
  ["bottom right", ArrowDownRight],
] as const;
type Corner = (typeof corners)[number][0];

const NO_KEYS: readonly string[] = [];
// The modal itself closes on Escape; the registration only claims focus.
const ignoreKey = () => false;

interface PreviewWindowProps {
  title: string;
  canOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  /** Moves the page into a tab beside the current one. Absent where no split can be made. */
  onSplit?: () => void;
  stageRef?: Ref<View>;
  review: ReactNode;
  children: ReactNode;
}

/** Keep the sandbox in its own stable branch. Reparenting an iframe reloads the page. */
export function PreviewWindow({
  title,
  canOpen,
  onOpen,
  onClose,
  onSplit,
  stageRef,
  review,
  children,
}: PreviewWindowProps) {
  // Tooltips draw inside this window: the shared overlay root is below a web Modal.
  const [tooltipHost, setTooltipHost] = useState<HTMLElement | null>(null);
  const captureTooltipHost = useCallback((node: View | null) => {
    setTooltipHost(isWeb ? (node as unknown as HTMLElement | null) : null);
  }, []);
  const [more, setMore] = useState(false);
  const toggle = useCallback(() => setMore((value) => !value), []);
  const dismiss = useCallback(() => setMore(false), []);
  // Opened over a dialog, such as the full Questions view, this window must become the top
  // focus scope. Otherwise that dialog pulls focus back while this modal traps it, and the two
  // hand focus to each other without end, which freezes the page.
  const layer = useGlobalOverlayLayer("modal", true);
  const setOverlayScope = useOverlayRegistration({
    keys: NO_KEYS,
    active: true,
    layer,
    onKeyDown: ignoreKey,
  });
  return (
    <Modal visible transparent onRequestClose={more ? dismiss : onClose}>
      <WindowChromeRootRegion corners="both">
        <View ref={setOverlayScope} style={styles.scope}>
          <TooltipHostProvider value={tooltipHost}>
            <View
              ref={stageRef}
              style={styles.window}
              testID="preview-zoom"
              accessibilityLabel={title}
            >
              {children}
              {more ? (
                <PressHighlight
                  accessibilityLabel="Dismiss review panel"
                  testID="preview-dismiss-review"
                  style={styles.dismiss}
                  onPress={dismiss}
                />
              ) : null}
              <FloatingControls
                title={title}
                canOpen={canOpen}
                onOpen={onOpen}
                onClose={onClose}
                onSplit={onSplit}
                more={more}
                toggle={toggle}
              >
                {review}
              </FloatingControls>
            </View>
          </TooltipHostProvider>
          <View ref={captureTooltipHost} pointerEvents="none" style={styles.tooltips} />
        </View>
      </WindowChromeRootRegion>
    </Modal>
  );
}

function FloatingControls({
  title,
  canOpen,
  onOpen,
  onClose,
  onSplit,
  more,
  toggle,
  children,
}: Omit<PreviewWindowProps, "review" | "stageRef"> & { more: boolean; toggle: () => void }) {
  const [corner, setCorner] = useState<Corner>("top right");
  const insets = useSafeAreaInsets();
  const left = corner.endsWith("left");
  const bottom = corner.startsWith("bottom");
  const chrome = useOwnedWindowChromeObstruction(left ? "top-left" : "top-right");
  const move = useCallback(
    (next: Corner) => {
      setCorner(next);
      toggle();
    },
    [toggle],
  );
  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.overlay,
        left && styles.left,
        bottom && styles.bottom,
        {
          top: Math.max(insets.top, chrome?.height ?? 0),
          right: insets.right,
          bottom: insets.bottom,
          left: insets.left,
        },
      ]}
    >
      <View style={styles.strip} testID="preview-toolbar">
        <ToolbarTip label="Open in browser" bottom={bottom}>
          <Button
            variant="ghost"
            style={styles.button}
            leftIcon={ExternalLink}
            accessibilityLabel="Open in browser"
            onPress={onOpen}
            disabled={!canOpen}
            testID="preview-open-browser"
          />
        </ToolbarTip>
        <ToolbarTip label="Versions, feedback and toolbar position" bottom={bottom}>
          <Button
            variant={more ? "secondary" : "ghost"}
            style={styles.button}
            leftIcon={Ellipsis}
            accessibilityLabel="More"
            aria-expanded={more}
            onPress={toggle}
            testID="preview-more"
          />
        </ToolbarTip>
        {onSplit ? (
          <ToolbarTip label="Open in split tab" bottom={bottom}>
            <Button
              variant="ghost"
              style={styles.button}
              leftIcon={Columns2}
              accessibilityLabel="Open in split tab"
              onPress={onSplit}
              testID="preview-split"
            />
          </ToolbarTip>
        ) : null}
        <ToolbarTip label="Close preview" bottom={bottom}>
          <Button
            variant="ghost"
            style={styles.button}
            leftIcon={X}
            accessibilityLabel="Close preview"
            onPress={onClose}
            testID="preview-close"
          />
        </ToolbarTip>
      </View>
      {more ? (
        <ScrollView
          style={styles.panel}
          testID="preview-review"
          contentContainerStyle={styles.content}
        >
          <Text style={styles.title}>{title}</Text>
          <View style={styles.positions}>
            <Text style={styles.label}>Move toolbar</Text>
            {corners.map(([name, Icon]) => (
              <PositionButton
                key={name}
                name={name}
                icon={Icon}
                chosen={corner === name}
                move={move}
              />
            ))}
          </View>
          {children}
        </ScrollView>
      ) : null}
    </View>
  );
}

function PositionButton({
  name,
  icon,
  chosen,
  move,
}: {
  name: Corner;
  icon: typeof ArrowUpLeft;
  chosen: boolean;
  move: (name: Corner) => void;
}) {
  const select = useCallback(() => move(name), [move, name]);
  const label = `Move toolbar to ${name}`;
  return (
    <ToolbarTip label={label} bottom={false}>
      <Button
        variant={chosen ? "secondary" : "ghost"}
        style={styles.button}
        leftIcon={icon}
        aria-pressed={chosen}
        accessibilityLabel={label}
        onPress={select}
      />
    </ToolbarTip>
  );
}

/** Names an icon-only toolbar button on hover or keyboard focus, away from the screen edge. */
function ToolbarTip({
  label,
  bottom,
  children,
}: {
  label: string;
  /** The toolbar sits at the bottom of the window, so the label goes above it. */
  bottom: boolean;
  children: ReactElement;
}) {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={bottom ? "top" : "bottom"} offset={8}>
        <TooltipText label={label} />
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  scope: { flex: 1 },
  window: { flex: 1, backgroundColor: theme.colors.surface0 },
  dismiss: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0 },
  tooltips: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0 },
  overlay: {
    position: "absolute",
    padding: theme.spacing[2],
    gap: theme.spacing[2],
    alignItems: "flex-end",
  },
  left: { alignItems: "flex-start" },
  bottom: { flexDirection: "column-reverse" },
  strip: {
    flexDirection: "row",
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.controlBorder,
    borderWidth: 1,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[0.5],
  },
  button: { minWidth: 44, minHeight: 44 },
  panel: {
    flexGrow: 0,
    flexShrink: 1,
    width: 400,
    maxWidth: "100%",
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.appearance ? theme.colors.popoverBorder : theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  content: { gap: theme.spacing[3], padding: theme.spacing[3] },
  title: {
    fontSize: theme.fontSize.lg,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  label: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    marginRight: theme.spacing[2],
  },
  positions: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
}));

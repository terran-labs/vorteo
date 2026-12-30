import { useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { useIsDockedChrome } from "@/appearance/shape";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { SidebarInsetContext } from "./sidebar-separator";
import { StyleSheet } from "react-native-unistyles";
import { COMPACT_RAIL_MARGIN } from "@/stores/panel-store/state";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import { SidebarRailThreadsPopover } from "./rail-threads-popover";

interface CompactProjectRailProps {
  header: ReactNode;
  footer: ReactNode;
  workspaceEntries: ReadonlyMap<string, SidebarWorkspaceEntry>;
  projects: SidebarProjectEntry[];
  onSelectProject: (key: string) => void;
  /** After a flyout Focus button focuses its item or Show threads in sidebar expands it. */
  onFocused: () => void;
}

/**
 * A docked frame's rule across the whole rail, through its margin and the sidebar's inset, like
 * the rules around the full sidebar's list. `hidden` keeps its place so the scroller never shifts.
 * A floating frame draws none: the fading scroller denotes overflowing projects there.
 */
export function RailRule({ hidden = false, testID }: { hidden?: boolean; testID: string }) {
  const inset = useContext(SidebarInsetContext);
  if (!useIsDockedChrome()) return null;
  return (
    <View
      pointerEvents="none"
      style={[
        styles.rule,
        hidden && styles.ruleHidden,
        inlineUnistylesStyle({ marginHorizontal: -(inset + COMPACT_RAIL_MARGIN) }),
      ]}
      testID={testID}
    />
  );
}

/** Whether the projects fill the scroller down to the footer, as the full sidebar's list rule. */
export function useReachesFooter() {
  const sizes = useRef({ viewport: 0, content: 0 });
  const [reaches, setReaches] = useState(true);
  const update = useCallback(() => {
    const { viewport, content } = sizes.current;
    setReaches(viewport === 0 || content === 0 || content >= viewport - 1);
  }, []);
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      sizes.current.viewport = event.nativeEvent.layout.height;
      update();
    },
    [update],
  );
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      sizes.current.content = height;
      update();
    },
    [update],
  );
  return { reaches, onLayout, onContentSizeChange };
}

export function CompactProjectRail({
  header,
  footer,
  workspaceEntries,
  projects,
  onFocused,
}: CompactProjectRailProps) {
  return (
    <View style={styles.rail} testID="compact-project-rail">
      {header}
      <RailRule testID="compact-rail-top-rule" />
      <View style={styles.body} testID="compact-rail-scroll">
        <SidebarRailThreadsPopover
          projects={projects}
          workspaceEntries={workspaceEntries}
          onExpand={onFocused}
          onFocused={onFocused}
        />
      </View>
      <RailRule hidden testID="compact-rail-bottom-rule" />
      {footer}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  rail: {
    flex: 1,
    minHeight: 0,
    alignItems: "center",
    paddingHorizontal: COMPACT_RAIL_MARGIN,
    paddingBottom: COMPACT_RAIL_MARGIN,
    gap: 2,
  },
  body: {
    flex: 1,
    width: "100%",
    alignItems: "center",
    paddingTop: 2,
  },
  rule: {
    alignSelf: "stretch",
    height: theme.borderWidth[1],
    backgroundColor: theme.colors.divider,
  },
  ruleHidden: { backgroundColor: "transparent" },
}));

import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { createContext, useContext, type ReactNode } from "react";
import { useIsDockedChrome } from "@/appearance/shape";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

export const SidebarInsetContext = createContext(0);

/**
 * A docked frame draws this divider through the sidebar's shared inset without moving padded
 * content; overlay edges preserve header and footer geometry while spacing animates. A floating
 * frame draws none: scroll edge fades denote overflowing content between sections there.
 */
export function SidebarSeparator({
  testID,
  edge,
}: { testID?: string; edge?: "top" | "bottom" } = {}) {
  const inset = useContext(SidebarInsetContext);
  if (!useIsDockedChrome()) return null;
  return (
    <View
      pointerEvents="none"
      style={[
        ruleStyles.separator,
        inlineUnistylesStyle(
          edge
            ? { position: "absolute" as const, left: -inset, right: -inset, [edge]: 0 }
            : { marginHorizontal: -inset },
        ),
      ]}
      testID={testID}
    />
  );
}

/**
 * Section boundary slot for sidebar global cards, hosting the section's resize grip as `children`.
 * A docked frame draws a full-width rule the grip overlays; a floating frame draws none, since
 * scroll fades indicate scrolling boundaries there.
 */
export function SidebarSectionRule({
  testID,
  lineHidden = false,
  children,
}: {
  testID?: string;
  /** Keeps the row and any grip but draws no line, as where nothing sits above it. */
  lineHidden?: boolean;
  children?: ReactNode;
}) {
  const inset = useContext(SidebarInsetContext);
  const docked = useIsDockedChrome();
  if (!docked && !children) return null;
  return (
    <View
      style={[
        ruleStyles.row,
        // A floating frame draws no line, so the slot takes no height: the grip that appears
        // when a section opens must not push its header down.
        !docked && ruleStyles.rowFloating,
        inlineUnistylesStyle({ marginHorizontal: -inset }),
      ]}
      testID={testID}
    >
      {docked && !lineHidden ? <View pointerEvents="none" style={ruleStyles.line} /> : null}
      {children}
    </View>
  );
}

const ruleStyles = StyleSheet.create((theme) => ({
  // Only the line takes space; a resize grip overlays it without pushing the section down.
  row: { height: theme.borderWidth[1], flexShrink: 0, zIndex: 1 },
  rowFloating: { height: 0 },
  line: { height: theme.borderWidth[1], backgroundColor: theme.colors.divider },
  separator: { borderBottomWidth: 1, borderBottomColor: theme.colors.divider },
}));

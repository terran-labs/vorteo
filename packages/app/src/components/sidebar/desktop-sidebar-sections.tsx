import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { DOCKED_SIDEBAR_BOX_PADDING } from "@/styles/floating-panel";

/**
 * The expanded desktop sidebar's parts: the toolbar, then the list and the footer. A docked frame
 * draws them as two framed boxes; a floating frame draws them in its single panel. Both use the
 * same tree, with the boxes laid out as if absent when floating, so switching the frame keeps
 * every part mounted: an open rename or a scroll position survives a theme arriving late.
 */
export function DesktopSidebarSections({
  twoPanel,
  children: [top, list, footer],
}: {
  twoPanel: boolean;
  /** The toolbar, the list and the footer, in that order. */
  children: [ReactNode, ReactNode, ReactNode];
}) {
  return (
    <>
      <View style={twoPanel ? styles.upperBox : styles.noBox}>{top}</View>
      <View style={twoPanel ? styles.lowerBox : styles.noBox}>
        {list}
        <View style={twoPanel ? styles.footer : styles.noBox}>{footer}</View>
      </View>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Floating: the wrapper takes no box, so its children lay out in the panel as before.
  noBox: { display: "contents" },
  // The upper box holds the toolbar row in the outermost shade.
  upperBox: {
    flexShrink: 0,
    backgroundColor: theme.colors.depthInstall,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    borderRadius: theme.shape.panelRadius,
    overflow: "hidden",
    paddingHorizontal: 6,
    paddingTop: 4,
  },
  // The lower box holds the list, then the footer, in the sidebar shade.
  lowerBox: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.depthWorkspace,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.controlBorder,
    borderRadius: theme.shape.panelRadius,
    overflow: "hidden",
    paddingHorizontal: DOCKED_SIDEBAR_BOX_PADDING,
    paddingTop: 4,
  },
  footer: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.divider,
    paddingBottom: 4,
  },
}));

import { StyleSheet } from "react-native-unistyles";

export const FLOATING_PANEL_INSET = 8;
export const FLOATING_PANEL_CONTROL_HEIGHT = 44;

/** Shared chrome for both navigation and the complete supporting-card group. */
export const floatingPanelStyles = StyleSheet.create((theme) => ({
  surface: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.shape.panelRadius,
    backgroundColor: theme.colors.surfaceSidebar,
    ...theme.shadow.md,
  },
}));

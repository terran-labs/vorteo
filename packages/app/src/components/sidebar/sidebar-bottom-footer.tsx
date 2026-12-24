import { useContext, useMemo, useRef } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SidebarIdentityFooter } from "@/components/sidebar-identity-footer";
import { DemoControls } from "@/demo/controls";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import type { PluginSidebarNavItem } from "@/sidebar-nav/model";
import { useSidebarNavItems } from "@/sidebar-nav/use-sidebar-nav-items";
import { useSidebarSpacing } from "@/styles/sidebar-spacing";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { SidebarFooterBlock, useFooterLeadingRule } from "./footer-rules";
import { SidebarInsetContext, SidebarSectionRule } from "./sidebar-separator";
import { SidebarStatusRows } from "./status-rows";

function SidebarFooterRows({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const { items } = useSidebarNavItems("footer");
  const rowsRef = useRef<View | null>(null);
  const visibleItems = items.filter(
    (item): item is PluginSidebarNavItem => item.kind === "plugin" && item.visible,
  );
  const rule = useFooterLeadingRule("rows", visibleItems.length > 0);
  if (visibleItems.length === 0) return null;
  return (
    <>
      {rule ? <SidebarSectionRule testID="sidebar-footer-separator" /> : null}
      <View ref={rowsRef} collapsable={false} style={styles.footerRows}>
        {visibleItems.map((item) => (
          <PluginSidebarItem
            key={item.key}
            group={item.group}
            section="footer"
            fallbackAnchorRef={rowsRef}
            onBeforeNavigate={onBeforeNavigate}
          />
        ))}
      </View>
    </>
  );
}

/**
 * The single canonical bottom footer shared by every sidebar surface (desktop and mobile main
 * sidebar, desktop and mobile Settings sidebar). Owns the bottom/horizontal inset,
 * `SidebarInsetContext`, scroll-cut-line rule, global status/decision rows, demo/plugin footer
 * rows, and the installation identity + quota row so sidebars cannot diverge in padding, layout,
 * or horizontal rules.
 */
export function SidebarBottomFooter({
  surface = "sidebar",
  includeGlobalCards = true,
  includeFolderMaintenance = false,
  topScrollRule,
  onBeforeNavigate,
  onOpenUpdates,
  versionTestID,
}: {
  surface?: "sidebar" | "rail" | "phone-settings";
  /** False while the sidebar lists the global cards in its Home panel instead. */
  includeGlobalCards?: boolean;
  /** True in the main workspace sidebar where folder tidy dialogs are hosted. */
  includeFolderMaintenance?: boolean;
  /** Override whether the scroll list directly above overflows (defaults to main sidebar list). */
  topScrollRule?: boolean;
  onBeforeNavigate?: () => void;
  /** Settings selects its own section; elsewhere the identity footer navigates there. */
  onOpenUpdates?: () => void;
  versionTestID?: string;
}) {
  const parentInset = useContext(SidebarInsetContext);
  const { inset: sidebarInset } = useSidebarSpacing();
  const targetInset = surface === "rail" ? 0 : sidebarInset;
  const extraInset = Math.max(0, targetInset - parentInset);
  const frameStyle = useMemo(
    () =>
      extraInset > 0
        ? [
            styles.frame,
            inlineUnistylesStyle({
              paddingHorizontal: extraInset,
              paddingBottom: surface === "sidebar" ? extraInset : 0,
            }),
          ]
        : styles.frame,
    [extraInset, surface],
  );
  const showSidebarRows = surface === "sidebar";

  return (
    <View style={frameStyle} testID="sidebar-bottom-footer">
      <SidebarInsetContext.Provider value={targetInset}>
        <SidebarFooterBlock topScrollRule={topScrollRule}>
          <SidebarStatusRows
            surface={surface}
            includeGlobalCards={includeGlobalCards}
            includeFolderMaintenance={includeFolderMaintenance}
            onBeforeNavigate={onBeforeNavigate}
          >
            {showSidebarRows ? <DemoControls /> : null}
            {showSidebarRows ? <SidebarFooterRows onBeforeNavigate={onBeforeNavigate} /> : null}
          </SidebarStatusRows>
          {showSidebarRows ? (
            <SidebarIdentityFooter
              onBeforeNavigate={onBeforeNavigate}
              onOpenUpdates={onOpenUpdates}
              versionTestID={versionTestID}
            />
          ) : null}
        </SidebarFooterBlock>
      </SidebarInsetContext.Provider>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: {
    flexShrink: 1,
    minHeight: 0,
  },
  footerRows: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1.5],
    gap: 2,
  },
}));

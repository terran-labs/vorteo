import { createContext, useContext, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import { panelSpacingForWidth } from "@/styles/use-panel-spacing";
import { SIDEBAR_PAGE_GUTTER, sidebarPageColumns } from "./sidebar-page-columns";
import { useSidebarWidth } from "./sidebar-width";
import { SidebarWorkspaceMetricsContext } from "./workspace-row-budget";

export const DASHBOARD_TITLE = "Dashboard";

const SidebarPageColumnsContext = createContext<1 | 2 | 3 | null>(null);

/** The columns of the grid around a page link; null outside one. */
export function useSidebarPageColumns() {
  return useContext(SidebarPageColumnsContext);
}

/**
 * The page links in one to three columns by the sidebar's width, read row by row. A link that has
 * nothing to show leaves no hole, and a last row that is not full ends early.
 */
export function SidebarPageGrid({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const width = useSidebarWidth();
  const { fontSize } = useContext(SidebarWorkspaceMetricsContext);
  const columns = sidebarPageColumns({
    width,
    inset: panelSpacingForWidth(width),
    fontSize,
    titles: [
      DASHBOARD_TITLE,
      t(builtinSidebarNavLabelKey("history")),
      t(builtinSidebarNavLabelKey("schedules")),
      t("graphFlows.title"),
      t("buildQueue.title"),
      t("sidebar.factoryCard.allTitle"),
    ],
  });
  return (
    <SidebarPageColumnsContext.Provider value={columns}>
      <View style={styles.grid}>{children}</View>
    </SidebarPageColumnsContext.Provider>
  );
}

/** One link's place in the grid. */
export function SidebarPageCell({
  columns,
  children,
}: {
  columns: 1 | 2 | 3;
  children: ReactNode;
}) {
  return <View style={[styles.cell, CELL_WIDTH[columns]]}>{children}</View>;
}

const CELL_WIDTH = {
  1: { width: "100%" },
  2: { width: "50%" },
  3: { width: "33.333%" },
} as const;

const styles = StyleSheet.create({
  // Each cell carries its own gutter, which the grid takes back at its right and lower edge. So
  // the cells end where the rows below them do, and a grid without cells takes no room.
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    marginRight: -SIDEBAR_PAGE_GUTTER,
    marginBottom: -SIDEBAR_PAGE_GUTTER,
  },
  cell: { paddingRight: SIDEBAR_PAGE_GUTTER, paddingBottom: SIDEBAR_PAGE_GUTTER },
});

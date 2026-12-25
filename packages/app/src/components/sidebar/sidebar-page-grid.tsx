import { createContext, useContext, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import { panelSpacingForWidth } from "@/styles/use-panel-spacing";
import {
  SIDEBAR_PAGE_GUTTER,
  sidebarPageColumns,
  sidebarPageCountsFit,
  sidebarQuestionsFitsCell,
} from "./sidebar-page-columns";
import { useVortonTouch } from "@/vorton-touch";
import { useSidebarWidth } from "./sidebar-width";
import { SidebarWorkspaceMetricsContext } from "./workspace-row-budget";

export const DASHBOARD_TITLE = "Dashboard";

const SidebarPageColumnsContext = createContext<1 | 2 | 3 | null>(null);
const SidebarPageCountsFitContext = createContext(true);
const SidebarQuestionsFitsCellContext = createContext(true);

/** The columns of the grid around a page link; null outside one. */
export function useSidebarPageColumns() {
  return useContext(SidebarPageColumnsContext);
}

/** Whether the grid's full rows have room for their counts; one that has none drops them all. */
export function useSidebarPageCountsFit() {
  return useContext(SidebarPageCountsFitContext);
}

/** Whether collapsed Questions fits its title and two inline buttons inside a single grid cell. */
export function useSidebarQuestionsFitsCell() {
  return useContext(SidebarQuestionsFitsCellContext);
}

/**
 * The page links in one to three columns by the sidebar's width, read row by row. A link that has
 * nothing to show leaves no hole, and an incomplete last row stretches across the grid width.
 */
export function SidebarPageGrid({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const width = useSidebarWidth();
  const { fontSize } = useContext(SidebarWorkspaceMetricsContext);
  const room = { width, inset: panelSpacingForWidth(width), fontSize };
  const counted = [t("buildQueue.title"), t("graphFlows.title")];
  const columns = sidebarPageColumns({
    ...room,
    titles: [
      DASHBOARD_TITLE,
      t(builtinSidebarNavLabelKey("history")),
      t(builtinSidebarNavLabelKey("schedules")),
      ...counted,
    ],
  });
  const touch = useVortonTouch();
  const countsFit = sidebarPageCountsFit({ ...room, titles: counted });
  const questionsFitsCell = sidebarQuestionsFitsCell({
    ...room,
    columns,
    touch,
    title: "Questions",
  });
  return (
    <SidebarPageColumnsContext.Provider value={columns}>
      <SidebarPageCountsFitContext.Provider value={countsFit}>
        <SidebarQuestionsFitsCellContext.Provider value={questionsFitsCell}>
          <View style={styles.grid}>{children}</View>
        </SidebarQuestionsFitsCellContext.Provider>
      </SidebarPageCountsFitContext.Provider>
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
  // flexGrow balances an odd last row (e.g. a lone trailing Questions tile) across the full grid width.
  2: { flexBasis: "50%", minWidth: "50%", flexGrow: 1 },
  3: { flexBasis: "33.333%", minWidth: "33.333%", flexGrow: 1 },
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

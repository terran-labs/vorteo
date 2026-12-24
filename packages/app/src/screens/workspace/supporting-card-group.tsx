import { PanePortal } from "@/panels/pane-context";
import { cardGridGroupStyle } from "@/agent-stream/card-grid";
import { useSidebarSpacing } from "@/styles/sidebar-spacing";
import { useIsDockedChrome } from "@/appearance/shape";
import { DOCKED_CARD_COLUMN_PADDING } from "@/styles/floating-panel";
import { StyleSheet } from "react-native-unistyles";
import type { ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { PortalHost } from "@gorhom/portal";
import { RetainedPanel } from "@/components/retained-panel";
import { CardColumn } from "@/agent-stream/columns/card-column";

/**
 * Whether the right-hand card column is on screen. `collapsed` is the single authority on width:
 * it already folds the column on a narrow window until the toggle asks for it, so a second width
 * rule here would leave that toggle doing nothing.
 */
export function shouldShowSupportingCardGroup({
  collapsed,
  supportingViewsVisible,
  cardsAgentId,
}: {
  collapsed?: boolean;
  supportingViewsVisible: boolean;
  cardsAgentId: string | null;
}): boolean {
  if (collapsed) return false;
  return supportingViewsVisible || Boolean(cardsAgentId);
}

/**
 * Which thread's cards the column shows. A file or terminal tab has none of its own, so the
 * column keeps the thread last looked at while its tab stays open, then any other open thread.
 */
export function resolveCardsAgentId({
  focusedAgentId,
  lastFocusedAgentId,
  openAgentIds,
}: {
  focusedAgentId: string | null;
  lastFocusedAgentId: string | null;
  openAgentIds: readonly string[];
}): string | null {
  if (focusedAgentId) return focusedAgentId;
  if (lastFocusedAgentId && openAgentIds.includes(lastFocusedAgentId)) return lastFocusedAgentId;
  return openAgentIds[0] ?? null;
}

/** Keep workspace panels at one React location when the focused conversation changes. */
export function SupportingCardGroup({
  visible,
  inline = false,
  supportingVisible,
  hostName,
  style,
  children,
  renderHeader,
  resizeHandle,
}: {
  visible: boolean;
  inline?: boolean;
  supportingVisible: boolean;
  hostName: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
  renderHeader?: () => ReactNode;
  resizeHandle?: ReactNode;
}) {
  const { headerHeight } = useSidebarSpacing();
  const docked = useIsDockedChrome();
  const supportingHost = `${hostName}${inline ? ":inline-cards" : ""}:supporting`;
  return (
    <>
      <PanePortal key={supportingHost} hostName={supportingHost}>
        <RetainedPanel active={supportingVisible} style={cardGridGroupStyle}>
          {children}
        </RetainedPanel>
      </PanePortal>
      <RetainedPanel active={visible} style={style} testID="workspace-supporting-cards">
        {renderHeader ? (
          <View
            style={[styles.header, { height: headerHeight }, docked && styles.dockedHeader]}
            testID="workspace-supporting-toolbar"
          >
            {renderHeader()}
          </View>
        ) : null}
        <View style={[styles.body, docked && styles.dockedBody]}>
          <CardColumn>
            <PortalHost name={hostName} />
            <PortalHost name={`${hostName}:supporting`} />
            <PortalHost name={`${hostName}:queue`} />
          </CardColumn>
          {resizeHandle}
        </View>
      </RetainedPanel>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  header: {
    height: theme.shape.headerHeight,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 0,
    flexShrink: 0,
  },
  dockedHeader: {
    backgroundColor: theme.colors.depthWorkspace,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  body: { flex: 1, minHeight: 0 },
  dockedBody: { padding: DOCKED_CARD_COLUMN_PADDING },
}));

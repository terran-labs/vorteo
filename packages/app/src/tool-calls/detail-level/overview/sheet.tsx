import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { Text, View } from "react-native";
import { type BottomSheetScrollViewMethods } from "@gorhom/bottom-sheet";
import { BottomSheetScrollView } from "@/components/ui/scroll-view";
import { Wrench } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  SheetVisibleFrame,
  type ContextBridge,
  useIsolatedBottomSheetVisibility,
} from "@/components/ui/isolated-bottom-sheet-modal";
import { useFullScreenSheetEscape } from "@/components/ui/isolated-bottom-sheet-modal/use-full-screen-escape";
import {
  TOOL_CALL_SHEET_FRAME,
  ToolCallSheetCloseButton,
  ToolCallSheetModal,
  useToolCallSheet,
  useToolCallSheetContextBridge,
} from "@/components/tool-call-sheet";
import { OverlayLayerProvider } from "@/lib/overlay-root";
import { useToolCallExpansionContextBridge } from "@/tool-calls/expansion-context";
import type { Theme } from "@/styles/theme";
import { useStickToBottomScroll } from "./stick-to-bottom";

interface OverviewToolCallGroupSheetProps {
  visible: boolean;
  summary: string;
  children: ReactNode;
  onClose: () => void;
}

const SNAP_POINTS = ["60%", "95%"];
const ThemedWrench = withUnistyles(Wrench);
const foregroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });

export function OverviewToolCallGroupSheet({
  visible,
  summary,
  children,
  onClose,
}: OverviewToolCallGroupSheetProps) {
  const scrollRef = useRef<BottomSheetScrollViewMethods>(null);
  const { fullScreen } = useToolCallSheet();
  const layer = useFullScreenSheetEscape(fullScreen && visible, onClose);
  const sheetContextBridge = useToolCallSheetContextBridge();
  const expansionContextBridge = useToolCallExpansionContextBridge();
  const contextBridge = useCallback<ContextBridge>(
    (content) => sheetContextBridge(expansionContextBridge(content)),
    [expansionContextBridge, sheetContextBridge],
  );
  const { sheetRef, handleSheetChange, handleSheetDismiss } = useIsolatedBottomSheetVisibility({
    visible,
    onClose,
  });

  const { handleScroll, handleContentSizeChange, scrollToLatestIfSticky, resetStickToBottom } =
    useStickToBottomScroll(scrollRef);
  useEffect(() => {
    if (!visible) {
      resetStickToBottom();
      return;
    }
    const frame = requestAnimationFrame(() => scrollToLatestIfSticky());
    return () => cancelAnimationFrame(frame);
  }, [children, resetStickToBottom, scrollToLatestIfSticky, visible]);

  return (
    <ToolCallSheetModal
      ref={sheetRef}
      contextBridge={contextBridge}
      fullScreen={fullScreen}
      snapPoints={SNAP_POINTS}
      index={0}
      enableDynamicSizing={false}
      onChange={handleSheetChange}
      onDismiss={handleSheetDismiss}
      backdropOpacity={0.5}
      enablePanDownToClose
    >
      <OverlayLayerProvider layer={fullScreen ? layer : 0}>
        <SheetVisibleFrame fullScreenFrame={TOOL_CALL_SHEET_FRAME}>
          <View style={styles.container} testID="tool-call-group-sheet">
            <View style={styles.header}>
              <View style={styles.headerLeft}>
                <ThemedWrench size={20} uniProps={foregroundMapping} />
                <Text
                  style={styles.headerTitle}
                  numberOfLines={2}
                  testID="tool-call-group-sheet-summary"
                >
                  {summary}
                </Text>
              </View>
              <ToolCallSheetCloseButton onClose={onClose} testID="tool-call-group-sheet-close" />
            </View>
            <BottomSheetScrollView
              ref={scrollRef}
              style={styles.content}
              onScroll={handleScroll}
              onContentSizeChange={handleContentSizeChange}
            >
              <View style={styles.contentContainer}>{children}</View>
            </BottomSheetScrollView>
          </View>
        </SheetVisibleFrame>
      </OverlayLayerProvider>
    </ToolCallSheetModal>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface2,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderBottomWidth: theme.docked ? theme.borderWidth[1] : 0,
    borderBottomColor: theme.colors.border,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
  },
  headerTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    flex: 1,
  },
  content: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface2,
  },
  contentContainer: {
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
}));

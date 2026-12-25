import { useCallback, useContext, useMemo, useState, type ReactElement } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useWindowDimensions } from "@/appearance/interface-geometry";
import { useIsDockedChrome } from "@/appearance/shape";
import type { SidebarStructure } from "@/folders-view/model/structure";
import {
  selectPinsVisible,
  useSidebarPinsVisibilityStore,
} from "@/stores/sidebar-pins-visibility-store";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import { GLOBAL_CARD_HEADER_HEIGHT } from "./global-card-budget";
import { GlobalCardLayoutContext, SidebarHeightContext } from "./global-card-shell";
import { GlobalPinnedCard } from "./global-pinned-card";
import { SidebarListHeader } from "./list-header";

/** The share of the list's room Pinned may fill, so the folders under it always keep the rest. */
const PINNED_SHARE = 0.6;

/** Where a docked frame draws Pinned. A floating one keeps it with the global cards. */
interface SidebarPinsPlace {
  /** The folder sidebar's header row, with its Pinned button, is drawn. */
  header: boolean;
  /** Pinned stands between that header and the list. */
  aboveList: boolean;
  /** Today's list draws its own Pinned section, which no button hides. */
  inTodaysList: boolean;
}

export function useSidebarPinsPlace(
  structure: SidebarStructure,
  groupMode: SidebarGroupMode,
): SidebarPinsPlace {
  const docked = useIsDockedChrome();
  const pinsVisible = useSidebarPinsVisibilityStore((state) => selectPinsVisible(state, groupMode));
  const header = docked && structure === "folders";
  return useMemo(
    () => ({ header, aboveList: header && pinsVisible, inTodaysList: docked && !header }),
    [docked, header, pinsVisible],
  );
}

/**
 * The header and Pinned for the top of the list. Where navigation scrolls with the list they
 * follow it inside the scroll; otherwise they stand still above the list.
 */
export function useSidebarListTop({
  place,
  groupMode,
  navigation,
  onBeforeNavigate,
}: {
  place: SidebarPinsPlace;
  groupMode: SidebarGroupMode;
  navigation: ReactElement | undefined;
  onBeforeNavigate?: () => void;
}): { still: ReactElement | null; scrolling: ReactElement | undefined } {
  const { header, aboveList } = place;
  const scrolls = navigation !== undefined;
  const top = useMemo(
    () =>
      header ? (
        <SidebarListTop
          groupMode={groupMode}
          pinned={aboveList}
          still={!scrolls}
          onBeforeNavigate={onBeforeNavigate}
        />
      ) : null,
    [aboveList, groupMode, header, onBeforeNavigate, scrolls],
  );
  return useMemo(
    () =>
      scrolls
        ? {
            still: null,
            scrolling: (
              <>
                {navigation}
                {top}
              </>
            ),
          }
        : { still: top, scrolling: undefined },
    [navigation, scrolls, top],
  );
}

function SidebarListTop({
  groupMode,
  pinned,
  still,
  onBeforeNavigate,
}: {
  groupMode: SidebarGroupMode;
  pinned: boolean;
  still: boolean;
  onBeforeNavigate?: () => void;
}) {
  const { height: windowHeight } = useWindowDimensions();
  const sidebarHeight = useContext(SidebarHeightContext) ?? windowHeight;
  const [listRoom, setListRoom] = useState<number | null>(null);
  const measureRoom = useCallback((event: LayoutChangeEvent) => {
    setListRoom(Math.round(event.nativeEvent.layout.height));
  }, []);
  const outer = useContext(GlobalCardLayoutContext);
  const room = still ? (listRoom ?? sidebarHeight) : sidebarHeight;
  const layout = useMemo(() => {
    const height = Math.max(0, Math.floor(room * PINNED_SHARE) - GLOBAL_CARD_HEADER_HEIGHT);
    return {
      ...outer,
      maxBodyHeight: height,
      allocations: { globalPinned: { maxHeight: height, maxDraggable: height } },
    };
  }, [outer, room]);
  return (
    <>
      {/* Fills the list's section, whose height the header and Pinned share with the list. */}
      {still ? <View pointerEvents="none" style={styles.room} onLayout={measureRoom} /> : null}
      <View style={styles.top}>
        <SidebarListHeader groupMode={groupMode} onBeforeNavigate={onBeforeNavigate} />
        {pinned ? (
          <GlobalCardLayoutContext.Provider value={layout}>
            <GlobalPinnedCard onBeforeNavigate={onBeforeNavigate} aboveList />
          </GlobalCardLayoutContext.Provider>
        ) : null}
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  room: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  top: { flexShrink: 0 },
});

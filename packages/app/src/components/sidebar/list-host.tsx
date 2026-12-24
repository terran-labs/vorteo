import { createContext, forwardRef, useContext } from "react";
import { View } from "react-native";
import { ScrollView, type SharedScrollViewProps } from "@/components/ui/scroll-view";

/**
 * True for a sidebar list drawn inside a scroller it shares with the sections above it. Such a
 * list brings no scroller of its own and leaves the sidebar's scroll reports to the shared one.
 */
export const SidebarListHostedContext = createContext(false);

/** A sidebar list's own web scroller, or only its rows where the list is hosted. */
export const SidebarListScroll = forwardRef<ScrollView, SharedScrollViewProps>(
  function SidebarListScroll(props, ref) {
    const hosted = useContext(SidebarListHostedContext);
    if (!hosted) return <ScrollView {...props} ref={ref} />;
    return (
      <View style={props.contentContainerStyle} testID={props.testID}>
        {props.children}
      </View>
    );
  },
);

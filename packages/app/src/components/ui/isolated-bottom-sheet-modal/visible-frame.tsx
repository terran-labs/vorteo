import type { ReactNode } from "react";
import { View, StyleSheet } from "react-native";
import { KEYBOARD_STATUS, useBottomSheetInternal } from "@gorhom/bottom-sheet";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useIsInsideFullScreenSheet } from "@/components/ui/bottom-sheet-scope";
import { FullScreenSheetInsets, type FullScreenSheetFrame } from "./full-screen";
import { getBottomSheetVisibleContentHeight } from "./visible-frame-layout";

/** Fixed-detent sheet content. The footer shares the sheet's translation below its lowest snap. */
export function SheetVisibleFrame({
  children,
  footer,
  fullScreenFrame,
}: {
  children: ReactNode;
  footer?: ReactNode;
  /** How the content sits on the screen when the sheet fills it. A drawer ignores this. */
  fullScreenFrame?: FullScreenSheetFrame;
}) {
  const fullScreen = useIsInsideFullScreenSheet();
  const { animatedDetentsState, animatedKeyboardState, animatedLayoutState, animatedPosition } =
    useBottomSheetInternal();
  const visibleStyle = useAnimatedStyle(() => {
    const { containerHeight, handleHeight } = animatedLayoutState.get();
    const keyboard = animatedKeyboardState.get();
    return {
      height: getBottomSheetVisibleContentHeight({
        containerHeight,
        handleHeight,
        contentPosition: animatedPosition.get(),
        lowestDetentPosition: animatedDetentsState.get().detents?.[0],
        keyboardHeight: keyboard.heightWithinContainer,
        isKeyboardVisible: keyboard.status === KEYBOARD_STATUS.SHOWN,
      }),
    };
  }, [animatedDetentsState, animatedKeyboardState, animatedLayoutState, animatedPosition]);
  const content = (
    <>
      <View style={styles.body}>{children}</View>
      {footer}
    </>
  );
  return (
    <Animated.View style={[styles.frame, visibleStyle]}>
      {fullScreen ? (
        <FullScreenSheetInsets {...fullScreenFrame}>{content}</FullScreenSheetInsets>
      ) : (
        content
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  frame: { minHeight: 0, overflow: "hidden" },
  body: { flex: 1, minHeight: 0 },
});

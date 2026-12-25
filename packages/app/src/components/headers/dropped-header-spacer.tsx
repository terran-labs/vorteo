import { useMemo } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { isWeb } from "@/constants/platform";

/**
 * Keeps the full-screen message editor below a camera cutout or status strip on the web, where it
 * takes the place of the header that padded for them. The native editor pads itself.
 */
export function DroppedHeaderSpacer() {
  const insets = useSafeAreaInsets();
  const style = useMemo(() => ({ height: insets.top }), [insets.top]);
  return isWeb && insets.top > 0 ? <View style={style} /> : null;
}

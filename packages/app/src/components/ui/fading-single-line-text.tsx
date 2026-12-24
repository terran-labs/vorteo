import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { fadeOverflowingEdge } from "./single-line-fade";

const DEFAULT_FADE_WIDTH_PX = 18;

function asHtmlElement(node: unknown): HTMLElement | null {
  return typeof HTMLElement !== "undefined" && node instanceof HTMLElement ? node : null;
}

export interface FadingSingleLineTextProps {
  children: ReactNode;
  style?: StyleProp<TextStyle>;
  containerStyle?: StyleProp<ViewStyle>;
  /** Width of the right-edge alpha fade in CSS pixels on web. */
  fadeWidth?: number;
  testID?: string;
}

/**
 * Single-line text that replaces dot-dot-dot ellipses with a background-agnostic CSS alpha edge
 * fade on web whenever the content overflows its container, leaving short labels completely crisp.
 * Falls back to single-line clipped text on native.
 */
export function FadingSingleLineText({
  children,
  style,
  containerStyle,
  fadeWidth = DEFAULT_FADE_WIDTH_PX,
  testID,
}: FadingSingleLineTextProps) {
  const clipRef = useRef<View | null>(null);
  const textRef = useRef<Text | null>(null);

  useLayoutEffect(() => {
    if (!isWeb) return;
    const clipEl = asHtmlElement(clipRef.current);
    const textEl = asHtmlElement(textRef.current);
    if (!clipEl || !textEl) return;

    // A name whose box fills its place keeps its size when the name changes, and the observer
    // stays silent. So a new name is observed anew.
    return fadeOverflowingEdge({ clip: clipEl, text: textEl, fadeWidth });
  }, [children, fadeWidth]);

  if (!isWeb) {
    return (
      <Text style={style} numberOfLines={1} ellipsizeMode="clip" testID={testID}>
        {children}
      </Text>
    );
  }

  return (
    <View
      ref={clipRef}
      style={[styles.webClip, containerStyle]}
      testID={testID ? `${testID}-clip` : undefined}
    >
      <Text ref={textRef} style={[style, styles.webNoWrap]} testID={testID}>
        {children}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  webClip: {
    flexDirection: "row",
    alignItems: "center",
    minWidth: 0,
    overflow: "hidden",
  },
  webNoWrap: {
    flexShrink: 0,
    _web: {
      whiteSpace: "nowrap",
    },
  },
});

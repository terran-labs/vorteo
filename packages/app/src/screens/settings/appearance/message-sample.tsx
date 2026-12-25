import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { settingsStyles } from "@/styles/settings";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

interface MessageSampleProps {
  /** The text size being typed; absent while the field holds no usable number. */
  contentFontSize: number | undefined;
  /** The active theme's text scale; the typed size is shown at the size it will be saved as. */
  fontScale: number;
  /** With room beside the controls, the sample shows the question as well as the answer. */
  withQuestion: boolean;
}

/** A short exchange in the theme and text size being chosen. */
export function MessageSample({ contentFontSize, fontScale, withQuestion }: MessageSampleProps) {
  const messageStyle = useMemo(() => {
    if (!contentFontSize) return styles.message;
    const fontSize = Math.round(contentFontSize * fontScale);
    return [
      styles.message,
      inlineUnistylesStyle({ fontSize, lineHeight: Math.round(fontSize * 1.4) }),
    ];
  }, [contentFontSize, fontScale]);
  return (
    <SettingsSection title="Preview" testID="settings-theme-sample">
      <View style={settingsStyles.card}>
        <Text style={styles.title}>Cabinet measurements</Text>
        <View style={styles.messages}>
          {withQuestion ? (
            <View style={styles.question}>
              <Text style={messageStyle}>Can we fit the fridge on the north wall?</Text>
            </View>
          ) : null}
          <Text style={messageStyle}>
            The opening is 38 inches wide. That leaves an inch on each side of the fridge.
          </Text>
        </View>
      </View>
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  title: {
    padding: theme.spacing[4],
    backgroundColor: theme.colors.surface2,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  messages: { padding: theme.spacing[4], gap: theme.spacing[4] },
  question: {
    backgroundColor: theme.colors.accentSubtle,
    borderRadius: theme.borderRadius.lg,
    padding: theme.spacing[3],
    marginLeft: theme.spacing[4] + theme.spacing[1],
  },
  message: {
    fontSize: theme.fontSize.content,
    lineHeight: Math.round(theme.fontSize.content * 1.4),
    color: theme.colors.foreground,
  },
}));
